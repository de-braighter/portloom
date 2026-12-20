package tuikit

import (
	"fmt"
	"strings"
	"sync"
)

// SemanticWidget binds a rendered 2D ScreenBuffer region to its Portloom semantic identity.
type SemanticWidget struct {
	ID            string
	PageKey       string
	PageState     string
	Slot          string
	Kind          string // button | input | link | badge | heading | region | row | filter | callout | markdown | markdown-heading | text
	OperationID   string
	FieldName     string
	HookID        string
	Role          string
	Label         string
	Tone          string
	BlockedReason string
	Invalid       bool
	Visible       bool
	Enabled       bool
	IsInput       bool
	IsButton      bool
	Focusable     bool
	IsContainer   bool
	ModalLayer    bool
	Rect          Rect

	OnActivate func()
}

// WidgetRegistry tracks every semantic widget rendered on the current terminal frame.
type WidgetRegistry struct {
	mu    sync.RWMutex
	items []*SemanticWidget
}

// NewWidgetRegistry creates an empty WidgetRegistry.
func NewWidgetRegistry() *WidgetRegistry {
	return &WidgetRegistry{}
}

// Reset clears all registered widgets before rendering a new frame.
func (r *WidgetRegistry) Reset() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.items = nil
}

// Register appends a SemanticWidget entry (defaulting Visible=true).
func (r *WidgetRegistry) Register(w *SemanticWidget) *SemanticWidget {
	r.mu.Lock()
	defer r.mu.Unlock()
	if !w.Visible {
		w.Visible = true
	}
	r.items = append(r.items, w)
	return w
}

// All returns a snapshot of all registered widgets.
func (r *WidgetRegistry) All() []*SemanticWidget {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]*SemanticWidget, len(r.items))
	copy(out, r.items)
	return out
}

// Focusables returns all visible, enabled, focusable widgets.
// If any modal-layer widget is present, Tab focus is trapped inside the modal layer.
func (r *WidgetRegistry) Focusables() []*SemanticWidget {
	r.mu.RLock()
	defer r.mu.RUnlock()
	hasModal := false
	for _, w := range r.items {
		if w.ModalLayer && w.Focusable && w.Enabled && w.Visible {
			hasModal = true
			break
		}
	}
	var out []*SemanticWidget
	for _, w := range r.items {
		if !w.Focusable || !w.Enabled || !w.Visible {
			continue
		}
		if hasModal && !w.ModalLayer {
			continue
		}
		out = append(out, w)
	}
	return out
}

// FindByID locates a widget by its stable ID.
func (r *WidgetRegistry) FindByID(id string) (*SemanticWidget, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	for _, w := range r.items {
		if w.ID == id {
			return w, true
		}
	}
	return nil, false
}

// FindButton locates a button widget by operationId, optional hookId, and optional label.
func (r *WidgetRegistry) FindButton(opID, hookID, label string) (*SemanticWidget, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	for _, w := range r.items {
		if w.Role != "button" && !w.IsButton {
			continue
		}
		if hookID != "" && w.HookID != hookID {
			continue
		}
		if opID != "" && w.OperationID != opID {
			continue
		}
		if label != "" && !strings.EqualFold(w.Label, label) {
			continue
		}
		return w, true
	}
	return nil, false
}

// FindInput locates an input widget bound to operationId + fieldName.
func (r *WidgetRegistry) FindInput(opID, fieldName string) (*SemanticWidget, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	for _, w := range r.items {
		if w.IsInput && w.OperationID == opID && w.FieldName == fieldName {
			return w, true
		}
	}
	return nil, false
}

// FindByRoleAndName searches widgets by ARIA role and case-insensitive label (optionally scoped by hookId).
func (r *WidgetRegistry) FindByRoleAndName(hookID, role, name string) (*SemanticWidget, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	for _, w := range r.items {
		if hookID != "" && w.HookID != hookID {
			continue
		}
		if role != "" && w.Role != role {
			continue
		}
		if name != "" && !strings.EqualFold(w.Label, name) {
			continue
		}
		return w, true
	}
	return nil, false
}

// FindBadge locates a badge widget by fieldName.
func (r *WidgetRegistry) FindBadge(fieldName string) (*SemanticWidget, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	for _, w := range r.items {
		if w.Kind == "badge" && w.FieldName == fieldName {
			return w, true
		}
	}
	return nil, false
}

// CheckLayoutOverlaps verifies that all active widgets lie inside [0, screenW) x [0, screenH)
// and that no two non-container widgets share screen cells.
func (r *WidgetRegistry) CheckLayoutOverlaps(screenW, screenH int) []string {
	r.mu.RLock()
	defer r.mu.RUnlock()
	hasModal := false
	for _, w := range r.items {
		if w.ModalLayer {
			hasModal = true
			break
		}
	}
	active := make([]*SemanticWidget, 0, len(r.items))
	for _, w := range r.items {
		if !w.Visible {
			continue
		}
		if hasModal && !w.ModalLayer {
			continue
		}
		active = append(active, w)
	}

	var issues []string
	for _, w := range active {
		if !w.Rect.InBounds(screenW, screenH) {
			issues = append(issues, fmt.Sprintf("out-of-bounds widget %s(%s) rect=%+v screen=%dx%d", w.ID, w.Label, w.Rect, screenW, screenH))
		}
	}
	for i := 0; i < len(active); i++ {
		a := active[i]
		if a.IsContainer {
			continue
		}
		for j := i + 1; j < len(active); j++ {
			b := active[j]
			if b.IsContainer {
				continue
			}
			if a.Rect.Intersects(b.Rect) {
				issues = append(issues, fmt.Sprintf("overlap %s(%s %+v) <-> %s(%s %+v)", a.ID, a.Label, a.Rect, b.ID, b.Label, b.Rect))
			}
		}
	}
	return issues
}
