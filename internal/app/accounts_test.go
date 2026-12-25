package app

import (
	"gitdesk/internal/store"
	"testing"
)

func TestAccountAddress(t *testing.T) {
	p := store.Account{ID: "1", User: "test", Host: "git.example", Protocol: "https"}
	remote, err := address(p, "company/team", "project")
	if err != nil || remote != "https://git.example/company/team/project.git" || !matchesAccount(p, remote) {
		t.Fatal(remote, err)
	}
	for _, v := range []string{"https://other@git.example/team/project", "https://git.example.evil/team/project", "http://git.example/team/project"} {
		if matchesAccount(p, v) {
			t.Fatal(v)
		}
	}
	for _, owner := range []string{"../team", "user@other", "org//team", "a?x"} {
		if _, err := address(p, owner, "project"); err == nil {
			t.Fatal(owner)
		}
	}
	p.Protocol = "ssh"
	if !matchesAccount(p, "git@git.example:team/project.git") {
		t.Fatal("SSH alias not matched")
	}
}
