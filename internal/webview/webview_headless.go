//go:build headless || !linux || !cgo

package webview

import (
	"fmt"
	"os"
	"os/signal"
	"syscall"
)

func Run(_ string, url string, _, _ int) (relaunch bool, err error) {
	fmt.Println("Headless mode. Open this local URL manually:", url)
	ch := make(chan os.Signal, 1)
	signal.Notify(ch, os.Interrupt, syscall.SIGTERM)
	<-ch
	return false, nil
}
