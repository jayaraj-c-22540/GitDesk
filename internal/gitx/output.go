package gitx

import (
	"bytes"
	"errors"
	"strings"
)

var ErrDiffPreviewLimit = errors.New("This diff exceeds the preview limits. Open the file in your editor or use Git in a terminal to inspect it. Working-tree changes can still be staged by file.")

// Keep the buffer as a field so io.Copy cannot bypass Write through ReadFrom.
type diffPreview struct {
	buffer   bytes.Buffer
	cancel   func()
	lines    int
	lineSize int
	exceeded bool
}

func (p *diffPreview) Write(chunk []byte) (int, error) {
	if !p.exceeded {
		p.exceeded = p.buffer.Len()+len(chunk) > 512<<10
		if !p.exceeded {
			for _, value := range chunk {
				p.lineSize++
				if value == '\n' {
					p.lines++
					p.lineSize = 0
				}
				if p.lines > 6000 || p.lineSize > 16<<10 {
					p.exceeded = true
					break
				}
			}
		}
		if p.exceeded {
			p.cancel()
		} else {
			return p.buffer.Write(chunk)
		}
	}
	return len(chunk), nil
}

type progressWriter struct {
	log    *limitedBuffer
	update func(string)
	record []byte
}

func (p *progressWriter) Write(chunk []byte) (int, error) {
	_, _ = p.log.Write(chunk)
	for _, value := range chunk {
		switch value {
		case '\r', '\n':
			line := strings.TrimPrefix(strings.TrimSpace(string(p.record)), "remote: ")
			for _, phase := range []string{"Enumerating objects", "Counting objects", "Compressing objects", "Receiving objects", "Resolving deltas", "Writing objects", "Updating files", "Checking out files", "Filtering content"} {
				if strings.HasPrefix(line, phase+":") {
					p.update(line)
					break
				}
			}
			p.record = p.record[:0]
		default:
			if len(p.record) < 256 {
				p.record = append(p.record, value)
			}
		}
	}
	return len(chunk), nil
}
