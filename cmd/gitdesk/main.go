package main

import (
	"context"
	"fmt"
	"log"
	"os"
	"os/exec"
	"time"

	"gitdesk/internal/app"
	"gitdesk/internal/version"
	"gitdesk/internal/webview"
)

func main() {
	if len(os.Args) == 2 && (os.Args[1] == "--version" || os.Args[1] == "-v") {
		fmt.Println("gitdesk", version.Version)
		return
	}
	logger := log.New(os.Stderr, "gitdesk: ", log.LstdFlags)
	application, err := app.New(logger)
	if err != nil {
		logger.Fatal(err)
	}

	url, err := application.Start()
	if err != nil {
		logger.Fatal(err)
	}
	fmt.Println("GitDesk local UI:", url)

	relaunch, err := webview.Run("GitDesk", url, 1440, 900)
	if err != nil {
		logger.Printf("window closed with error: %v", err)
	}

	ctx := context.Background()
	if !relaunch {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, 3*time.Second)
		defer cancel()
	}
	if err := application.Shutdown(ctx); err != nil {
		logger.Printf("shutdown: %v", err)
	}
	if relaunch {
		if err := relaunchApplication(); err != nil {
			logger.Fatalf("relaunch: %v", err)
		}
	}
}

func relaunchApplication() error {
	executable, err := os.Executable()
	if err != nil {
		return err
	}
	cmd := exec.Command(executable, os.Args[1:]...)
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	return cmd.Start()
}
