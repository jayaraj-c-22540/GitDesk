package app

import (
	"fmt"
	"net/http"
	"slices"
	"strings"
	"unicode/utf8"

	"gitdesk/internal/store"
)

const maxDraftTemplates = 20

func (a *App) saveDraftTemplates(w http.ResponseWriter, r *http.Request) {
	var request struct {
		Templates []store.DraftTemplate `json:"templates"`
	}
	if !decode(w, r, &request) {
		return
	}
	templates, err := normalizeDraftTemplates(request.Templates)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error(), "DRAFT_TEMPLATE")
		return
	}
	if err := a.store.SetDraftTemplates(templates); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error(), "CONFIG")
		return
	}
	writeJSON(w, http.StatusOK, templates)
}

// normalizeDraftTemplates upper-cases names, which become the [NAME] tag of the
// commit summary and keep them distinct from the built-in template values.
func normalizeDraftTemplates(templates []store.DraftTemplate) ([]store.DraftTemplate, error) {
	if len(templates) > maxDraftTemplates {
		return nil, fmt.Errorf("You can keep up to %d custom templates.", maxDraftTemplates)
	}
	result := make([]store.DraftTemplate, 0, len(templates))
	for _, template := range templates {
		name := strings.ToUpper(strings.TrimSpace(template.Name))
		instructions := strings.TrimSpace(template.Instructions)
		if name == "" || len(name) > 20 || strings.Trim(name, "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_") != "" {
			return nil, fmt.Errorf("Template names must be 1–20 letters, digits, hyphens, or underscores.")
		}
		if slices.Contains([]string{"FIX", "FEATURE", "ENHANCEMENT", "RELEASE"}, name) ||
			slices.ContainsFunc(result, func(other store.DraftTemplate) bool { return other.Name == name }) {
			return nil, fmt.Errorf("A template named %s already exists.", name)
		}
		if instructions == "" || utf8.RuneCountInString(instructions) > 2000 {
			return nil, fmt.Errorf("Template instructions must be 1–2,000 characters.")
		}
		result = append(result, store.DraftTemplate{Name: name, Instructions: instructions})
	}
	return result, nil
}
