package app

import (
	"bytes"
	"encoding/json"
	"errors"
	"path/filepath"
	"strings"
)

const (
	// The event stream includes the contents of files that Copilot reads.
	maxDraftOutput = 16 << 20
	maxDraftLive   = 8 << 10
)

// draftOutput buffers the Copilot event stream and reports the text and file
// reads received so far.
type draftOutput struct {
	buffer bytes.Buffer
	report func(string)
	dir    string
	parsed int
	live   string
}

func (o *draftOutput) Write(p []byte) (int, error) {
	if o.buffer.Len()+len(p) > maxDraftOutput {
		return 0, errors.New("Copilot response exceeded the size limit")
	}
	o.buffer.Write(p)
	if o.report == nil {
		return len(p), nil
	}
	changed := false
	for {
		line, _, complete := bytes.Cut(o.buffer.Bytes()[o.parsed:], []byte("\n"))
		if !complete {
			break
		}
		o.parsed += len(line) + 1
		if text := o.liveText(line); text != "" {
			o.live += text
			changed = true
		}
	}
	if changed {
		if len(o.live) > maxDraftLive {
			o.live = strings.ToValidUTF8(o.live[len(o.live)-maxDraftLive:], "")
		}
		o.report(o.live)
	}
	return len(p), nil
}

func (o *draftOutput) liveText(line []byte) string {
	var event struct {
		Type string `json:"type"`
		Data struct {
			DeltaContent string `json:"deltaContent"`
			ToolName     string `json:"toolName"`
			Arguments    struct {
				Path    string `json:"path"`
				Pattern string `json:"pattern"`
			} `json:"arguments"`
		} `json:"data"`
	}
	// Events with other shapes are ignored here; the final parse validates them.
	if json.Unmarshal(line, &event) != nil {
		return ""
	}
	switch event.Type {
	case "assistant.message_delta", "assistant.reasoning_delta":
		return event.Data.DeltaContent
	case "tool.execution_start":
		target := strings.TrimPrefix(event.Data.Arguments.Path, o.dir+string(filepath.Separator))
		detail := strings.TrimSpace(event.Data.Arguments.Pattern + " " + target)
		return "\n› " + event.Data.ToolName + " " + detail + "\n"
	}
	return ""
}
