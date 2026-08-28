package main

import (
	"context"
	"fmt"
	"log"
	"os"
	"time"

	"gitdesk/internal/app"
	"gitdesk/internal/webview"
)

func main() {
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

	if err := webview.Run("GitDesk", url, 1440, 900); err != nil {
		logger.Printf("window closed with error: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	if err := application.Shutdown(ctx); err != nil {
		logger.Printf("shutdown: %v", err)
	}
}

