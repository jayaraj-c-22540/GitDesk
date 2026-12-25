package app

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"gitdesk/internal/gitx"
	"gitdesk/internal/store"
)

var githubClient = &http.Client{Timeout: 25 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}

// Use only the fixed GitHub API origin. Never forward a credential to a repository URL.
func githubAPI(r *http.Request, token, endpoint string, body any, result any) error {
	method := "GET"
	var data bytes.Buffer
	if body != nil {
		method = "POST"
		if err := json.NewEncoder(&data).Encode(body); err != nil {
			return err
		}
	}
	req, err := http.NewRequestWithContext(r.Context(), method, "https://api.github.com"+endpoint, &data)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("Content-Type", "application/json")
	response, err := githubClient.Do(req)
	if err != nil {
		return errors.New("GitHub did not respond. Check your connection and whether the repository already exists before retrying")
	}
	defer response.Body.Close()
	switch response.StatusCode {
	case 200, 201:
		return json.NewDecoder(response.Body).Decode(result)
	case 401:
		return errors.New("GitHub rejected the credential. Reconnect your account")
	case 403, 404:
		return errors.New("Check token permissions, organization access and GitHub rate limits")
	case 422:
		return errors.New("Check the repository name and whether it already exists. Use Connect for an existing repository")
	default:
		return errors.New("GitHub could not complete this request")
	}
}

func (a *App) github(w http.ResponseWriter, r *http.Request) {
	var q struct {
		Action, Account, Owner, Name, Token string
		Private                             *bool
		Page                                int
	}
	if !decode(w, r, &q) {
		return
	}
	fail := func(message string) { writeError(w, 400, message, "GITHUB") }
	profile := findAccount(a.store.Get(), q.Account)
	if profile.Host != "github.com" || profile.Protocol != "https" {
		fail("Select a GitHub HTTPS account")
		return
	}
	g := accountRunner(gitx.Runner{}, profile)
	input := "protocol=https\nhost=github.com\nusername=" + profile.User + "\n"
	if q.Token != "" && strings.ContainsAny(q.Token, "\r\n\x00") {
		fail("Invalid access token")
		return
	}
	if q.Token == "" {
		out, err := g.RunInput([]byte(input+"\n"), "credential", "fill")
		if err == nil {
			for _, line := range strings.Split(out, "\n") {
				if value, ok := strings.CutPrefix(line, "password="); ok {
					q.Token = value
				}
			}
		}
	}
	if q.Token == "" {
		fail("Connect this GitHub account with an access token first")
		return
	}
	var user struct{ Login string }
	if err := githubAPI(r, q.Token, "/user", nil, &user); err != nil {
		fail(err.Error())
		return
	}
	if !strings.EqualFold(user.Login, profile.User) {
		fail("GitHub returned a different username. Check the selected profile")
		return
	}
	switch q.Action {
	case "connect":
		if _, err := g.RunInput([]byte(input+"password="+q.Token+"\n\n"), "credential", "approve"); err != nil {
			fail("Could not save the credential")
			return
		}
		saved, e := g.RunInput([]byte(input+"\n"), "credential", "fill")
		if e != nil || !strings.Contains("\n"+saved+"\n", "\npassword="+q.Token+"\n") {
			fail("GitHub accepted the token but Git could not retrieve it from the helper")
			return
		}
		if err := a.store.ChangeAccounts(func(c *store.Config) error {
			for i, p := range c.Accounts {
				if p.ID == profile.ID {
					c.Accounts[i].Verified = time.Now().Unix()
				}
			}
			return nil
		}); err != nil {
			fail("Could not save verification status")
			return
		}
		writeJSON(w, 200, map[string]string{"login": user.Login, "helper": g.AccountHelper})
	case "list":
		var repos []struct {
			FullName string `json:"full_name"`
			Private  bool   `json:"private"`
		}
		if q.Page < 1 {
			q.Page = 1
		}
		if err := githubAPI(r, q.Token, "/user/repos?sort=updated&per_page=50&page="+strconv.Itoa(q.Page), nil, &repos); err != nil {
			fail(err.Error())
			return
		}
		writeJSON(w, 200, repos)
	case "create":
		if !slugPattern.MatchString(q.Owner) || !slugPattern.MatchString(q.Name) || q.Owner == ".." || q.Owner == "." || q.Name == "." || q.Name == ".." || q.Private == nil {
			fail("Check the owner, name and visibility")
			return
		}
		endpoint := "/user/repos"
		if !strings.EqualFold(user.Login, q.Owner) {
			endpoint = "/orgs/" + q.Owner + "/repos"
		}
		var repo struct {
			FullName string `json:"full_name"`
		}
		if err := githubAPI(r, q.Token, endpoint, map[string]any{"name": q.Name, "private": *q.Private, "auto_init": false}, &repo); err != nil {
			fail(err.Error())
			return
		}
		if !strings.EqualFold(repo.FullName, q.Owner+"/"+q.Name) {
			fail("GitHub returned a different repository name. Check the repository on GitHub before connecting")
			return
		}
		writeJSON(w, 201, repo)
	default:
		fail("Unknown GitHub action")
	}
}
