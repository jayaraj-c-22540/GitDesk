package app

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"gitdesk/internal/gitx"
	"gitdesk/internal/store"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

var hostPattern = regexp.MustCompile("^[a-zA-Z0-9][a-zA-Z0-9.-]*(:[0-9]+)?$")
var slugPattern = regexp.MustCompile("^[a-zA-Z0-9_.-]+$")

func findAccount(c store.Config, id string) store.Account {
	for _, p := range c.Accounts {
		if p.ID == id {
			return p
		}
	}
	return store.Account{}
}

func accountRunner(g gitx.Runner, p store.Account) gitx.Runner {
	if p.Protocol == "https" {
		g.AccountHost, g.AccountUser = p.Host, p.User
		helper, _ := g.Run("config", "--global", "--get", "credential.helper")
		switch strings.TrimSpace(helper) {
		case "manager", "manager-core", "libsecret", "osxkeychain", "wincred":
			g.AccountHelper = strings.TrimSpace(helper)
		default:
			g.AccountHelper = "cache --timeout=28800"
		}
	}
	return g
}

func address(p store.Account, owner, name string) (string, error) {
	path := owner + "/" + name
	for _, part := range strings.Split(path, "/") {
		if !slugPattern.MatchString(part) || part == "." || part == ".." {
			return "", errors.New("check the owner and repository name")
		}
	}
	if p.ID == "" {
		return "", errors.New("select an existing account")
	}
	if p.Protocol == "ssh" {
		return "ssh://git@" + p.Host + "/" + path + ".git", nil
	}
	return "https://" + p.Host + "/" + path + ".git", nil
}

func (a *App) assign(path, id string) error {
	return a.store.ChangeAccounts(func(c *store.Config) error {
		if id == "" {
			delete(c.Assignments, path)
			return nil
		}
		if findAccount(*c, id).ID == "" {
			return errors.New("account no longer exists")
		}
		c.Assignments[path] = id
		return nil
	})
}

func matchesAccount(p store.Account, raw string) bool {
	if p.Protocol == "ssh" && strings.HasPrefix(raw, "git@"+p.Host+":") {
		return true
	}
	u, e := url.Parse(raw)
	return e == nil && u.Scheme == p.Protocol && strings.EqualFold(u.Host, p.Host) &&
		(p.Protocol == "ssh" || u.User == nil || u.User.Username() == p.User)
}

// Only expose display metadata, never raw URLs or helper commands.
func (a *App) accountHosts(w http.ResponseWriter, r *http.Request) {
	hosts := map[string]map[string]string{}
	cfg := a.store.Get()
	for _, path := range cfg.Recent {
		if r.Context().Err() != nil {
			return
		}
		g := gitx.Runner{Dir: path}
		row := map[string]string{"favorite": strconv.FormatBool(cfg.Favorites[path]), "opened": strconv.FormatInt(cfg.LastOpened[path], 10), "status": "Unavailable"}
		hosts[path] = row
		if _, err := os.Stat(path); os.IsNotExist(err) {
			row["status"] = "Missing"
			continue
		}
		root, err := g.Run("rev-parse", "--show-prefix")
		if err != nil || strings.TrimSpace(root) != "" {
			continue
		}
		row["status"] = "Open to check"
		if r.URL.Query().Has("status") {
			if output, e := g.Run("--no-optional-locks", "status", "--porcelain", "--untracked-files=normal"); e == nil {
				row["status"] = "Clean"
				if output != "" {
					row["status"] = "Modified"
				}
			}
		}
		branch, _ := g.Run("symbolic-ref", "--quiet", "--short", "HEAD")
		upstream, _ := g.Run("config", "--get", "branch."+strings.TrimSpace(branch)+".remote")
		remotes, err := g.Remotes()
		if err != nil {
			continue
		}
		_, raw := gitx.PrimaryRemote(strings.TrimSpace(upstream)+"/", remotes)
		row["branch"] = strings.TrimSpace(branch)
		web, _ := gitx.RemoteWebURL(raw)
		if u, e := url.Parse(web); e == nil && u.Hostname() != "" {
			row["host"] = strings.ToLower(u.Hostname())
		} else if len(remotes) == 0 {
			row["host"] = ""
		}
	}
	writeJSON(w, 200, hosts)
}

func (a *App) identity(w http.ResponseWriter, r *http.Request) {
	var q struct {
		Path, Name, Email string
		Save              bool
	}
	if !decode(w, r, &q) {
		return
	}
	g := gitx.Runner{}
	scope := "--global"
	if q.Path != "" {
		active, e := a.runner()
		if e != nil || active.Dir != q.Path {
			writeError(w, 409, "Reopen settings for the current repository.", "IDENTITY")
			return
		}
		g = active
		scope = "--local"
	}
	if q.Save {
		if strings.TrimSpace(q.Name) == "" || strings.TrimSpace(q.Email) == "" || strings.ContainsAny(q.Name+q.Email, "\r\n\x00<>") {
			writeError(w, 400, "Enter a name and email without angle brackets.", "IDENTITY")
			return
		}
		a.operationMutex().Lock()
		defer a.operationMutex().Unlock()
		for _, entry := range [][2]string{{"user.name", q.Name}, {"user.email", q.Email}} {
			if _, e := g.Run("config", scope, entry[0], strings.TrimSpace(entry[1])); e != nil {
				writeGitError(w, e)
				return
			}
		}
	}
	name, _ := g.Run("config", scope, "--get", "user.name")
	email, _ := g.Run("config", scope, "--get", "user.email")
	helper, _ := g.Run("config", "--global", "--get", "credential.helper")
	helper = strings.TrimSpace(helper)
	switch helper {
	case "manager", "manager-core", "libsecret", "osxkeychain", "wincred", "cache", "store", "":
	default:
		helper = "Custom"
	}
	binary, _ := exec.LookPath("git")
	agent := "No SSH agent socket configured"
	if os.Getenv("SSH_AUTH_SOCK") != "" {
		agent = "SSH agent socket configured"
	}
	writeJSON(w, 200, map[string]string{"name": strings.TrimSpace(name), "email": strings.TrimSpace(email), "helper": helper, "binary": binary, "agent": agent})
}

func (a *App) accounts(w http.ResponseWriter, r *http.Request) {
	var q struct {
		Action, Path, Password, Repository, Owner string
		Profile                                   store.Account
	}
	if !decode(w, r, &q) {
		return
	}
	p := q.Profile
	var err error
	message := "Account updated"
	switch q.Action {
	case "disconnect":
		profile := findAccount(a.store.Get(), p.ID)
		if profile.Protocol != "https" {
			err = errors.New("choose an HTTPS profile")
			break
		}
		g := accountRunner(gitx.Runner{}, profile)
		input := "protocol=https\nhost=" + profile.Host + "\nusername=" + profile.User + "\n\n"
		if _, e := g.RunInput([]byte(input), "credential", "reject"); e != nil {
			err = errors.New("could not clear credentials through Git")
			break
		}
		err = a.store.ChangeAccounts(func(c *store.Config) error {
			for i, item := range c.Accounts {
				if item.ID == profile.ID {
					c.Accounts[i].Verified = 0
					c.Accounts[i].Checked = 0
					c.Accounts[i].Readable = false
				}
			}
			return nil
		})
	case "favorite":
		err = a.store.ChangeAccounts(func(c *store.Config) error {
			if !slices.Contains(c.Recent, q.Path) {
				return errors.New("unknown repository")
			}
			if c.Favorites == nil {
				c.Favorites = map[string]bool{}
			}
			c.Favorites[q.Path] = !c.Favorites[q.Path]
			return nil
		})
	case "edit":
		err = a.store.ChangeAccounts(func(c *store.Config) error {
			for i, item := range c.Accounts {
				if item.ID != p.ID {
					continue
				}
				if strings.TrimSpace(p.Name) == "" {
					return errors.New("enter a display name")
				}
				if _, e := address(item, p.Owner, "test"); e != nil {
					return e
				}
				c.Accounts[i].Name = strings.TrimSpace(p.Name)
				c.Accounts[i].Owner = p.Owner
				return nil
			}
			return errors.New("account no longer exists")
		})
	case "add":
		p.Checked, p.Readable, p.Verified = 0, false, 0
		p.Host = strings.ToLower(strings.TrimSpace(p.Host))
		p.Name = strings.TrimSpace(p.Name)
		p.User = strings.TrimSpace(p.User)
		if !hostPattern.MatchString(p.Host) || p.Name == "" || p.User == "" || strings.ContainsAny(p.User, "\r\n\x00") || (p.Protocol != "https" && p.Protocol != "ssh") {
			writeError(w, 400, "Check the account name, host and username.", "ACCOUNT")
			return
		}
		var id [16]byte
		if _, err = rand.Read(id[:]); err != nil {
			break
		}
		p.ID = hex.EncodeToString(id[:])
		if _, err = address(p, p.Owner, "test"); err != nil {
			break
		}
		err = a.store.ChangeAccounts(func(c *store.Config) error {
			for _, other := range c.Accounts {
				if other.Host == p.Host && other.User == p.User && other.Protocol == p.Protocol {
					return errors.New("this account already exists")
				}
			}
			c.Accounts = append(c.Accounts, p)
			return nil
		})
	case "remove":
		err = a.store.ChangeAccounts(func(c *store.Config) error {
			if c.Preferences.DefaultAccount == p.ID {
				c.Preferences.DefaultAccount = ""
			}
			c.Accounts = slices.DeleteFunc(c.Accounts, func(item store.Account) bool { return item.ID == p.ID })
			for path, id := range c.Assignments {
				if id == p.ID {
					delete(c.Assignments, path)
				}
			}
			return nil
		})
	case "assign":
		cfg := a.store.Get()
		if !slices.Contains(cfg.Recent, q.Path) && cfg.Assignments[q.Path] == "" {
			writeError(w, 400, "Open this repository first.", "ACCOUNT")
			return
		}
		if p.ID != "" {
			profile := findAccount(cfg, p.ID)
			remotes, e := (gitx.Runner{Dir: q.Path}).Remotes()
			if e != nil || len(remotes) > 0 && !slices.ContainsFunc(remotes, func(remote gitx.RemoteInfo) bool { return matchesAccount(profile, remote.Fetch) }) {
				err = errors.New("Choose an account matching the remote host and protocol, or edit the remote first")
				break
			}
		}
		err = a.assign(q.Path, p.ID)
	case "test":
		p = findAccount(a.store.Get(), p.ID)
		var remote string
		remote, err = address(p, q.Owner, q.Repository)
		if err != nil {
			break
		}
		g := accountRunner(gitx.Runner{}, p)
		if q.Password != "" {
			if p.Protocol != "https" || strings.ContainsAny(q.Password, "\r\n\x00") {
				err = errors.New("use an HTTPS account and a single-line token")
				break
			}
			credential := []byte("protocol=https\nhost=" + p.Host + "\nusername=" + p.User + "\npassword=" + q.Password + "\n\n")
			// Test with a temporary helper before updating the saved credential.
			test := g
			dir, e := os.MkdirTemp("/tmp", "gitdesk-cache-")
			if e != nil {
				err = e
				break
			}
			defer os.Remove(dir)
			socket := dir + "/socket"
			test.AccountHelper = "cache --timeout=120 --socket=" + socket
			defer test.Run("credential-cache", "--socket="+socket, "exit")
			if _, e = test.RunInput(credential, "credential", "approve"); e != nil {
				err = errors.New("cannot start temporary credential cache")
				break
			}
			if _, e = test.Run("ls-remote", "--", remote, "HEAD"); e != nil {
				err = errors.New("Connection failed. Check the token and repository access.")
				break
			}
			if _, err = g.RunInput(credential, "credential", "approve"); err != nil {
				err = errors.New("could not save credentials")
				break
			}
			message = "Repository readable · credential helper: " + g.AccountHelper
			break
		}
		_, err = g.Run("ls-remote", "--", remote, "HEAD")
		if err != nil {
			err = errors.New("Cannot read this repository. Check the host, repository path and access permissions.")
		}
		message = "Repository is readable"
	default:
		err = errors.New("unknown account action")
	}
	if q.Action == "test" && p.ID != "" {
		saveErr := a.store.ChangeAccounts(func(c *store.Config) error {
			for i, profile := range c.Accounts {
				if profile.ID == p.ID {
					c.Accounts[i].Checked = time.Now().Unix()
					c.Accounts[i].Readable = err == nil
				}
			}
			return nil
		})
		if err == nil {
			err = saveErr
		}
	}
	if err != nil {
		writeError(w, 400, err.Error(), "ACCOUNT")
		return
	}
	writeJSON(w, 200, map[string]string{"message": message, "id": p.ID})
}
