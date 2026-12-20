//go:build windows

package win32kit

import (
	"strings"
	"sync"

	"golang.org/x/sys/windows"
)

// SemanticControl binds a real Win32 HWND to its Portloom semantic identity.
type SemanticControl struct {
	HWND           windows.Handle
	ControlID      int
	PageKey        string
	PageState      string
	Slot           string
	Kind           string
	OperationID    string
	FieldName      string
	HookID         string
	AriaRole       string
	AccessibleName string
	Tone           string
	BlockedReason  string
	Invalid        bool
	Visible        bool
	Enabled        bool
	IsInput        bool
	IsButton       bool

	OnClick func()
}

// ControlRegistry indexes every live Win32 HWND created for the current page.
type ControlRegistry struct {
	mu      sync.RWMutex
	nextID  int
	items   []*SemanticControl
	byID    map[int]*SemanticControl
	byHWND  map[windows.Handle]*SemanticControl
	inputID map[string]windows.Handle // opID + ":" + fieldName -> EDIT HWND
}

// NewControlRegistry creates an empty registry.
func NewControlRegistry() *ControlRegistry {
	return &ControlRegistry{
		nextID:  1000,
		byID:    map[int]*SemanticControl{},
		byHWND:  map[windows.Handle]*SemanticControl{},
		inputID: map[string]windows.Handle{},
	}
}

// Reset clears all entries (called before rebuilding a page's child HWNDs).
func (r *ControlRegistry) Reset() {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.nextID = 1000
	r.items = nil
	r.byID = map[int]*SemanticControl{}
	r.byHWND = map[windows.Handle]*SemanticControl{}
	r.inputID = map[string]windows.Handle{}
}

// AllocID reserves a unique Win32 control identifier.
func (r *ControlRegistry) AllocID() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	id := r.nextID
	r.nextID++
	return id
}

// Register stores a SemanticControl metadata entry for an HWND.
func (r *ControlRegistry) Register(ctrl *SemanticControl) *SemanticControl {
	r.mu.Lock()
	defer r.mu.Unlock()
	if ctrl.ControlID == 0 {
		ctrl.ControlID = r.nextID
		r.nextID++
	}
	ctrl.Visible = IsWindowVisible(ctrl.HWND)
	ctrl.Enabled = IsWindowEnabled(ctrl.HWND)
	r.items = append(r.items, ctrl)
	r.byID[ctrl.ControlID] = ctrl
	if ctrl.HWND != 0 {
		r.byHWND[ctrl.HWND] = ctrl
	}
	if ctrl.IsInput && ctrl.OperationID != "" && ctrl.FieldName != "" {
		r.inputID[ctrl.OperationID+":"+ctrl.FieldName] = ctrl.HWND
	}
	return ctrl
}

// ByID looks up a control by Win32 HMENU control ID.
func (r *ControlRegistry) ByID(id int) (*SemanticControl, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	c, ok := r.byID[id]
	return c, ok
}

// ByHWND looks up a control by its real Win32 HWND.
func (r *ControlRegistry) ByHWND(hwnd windows.Handle) (*SemanticControl, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	c, ok := r.byHWND[hwnd]
	return c, ok
}

// All returns a snapshot of all registered controls.
func (r *ControlRegistry) All() []*SemanticControl {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]*SemanticControl, len(r.items))
	copy(out, r.items)
	return out
}

// FindButton locates a button control by operationId or accessibleName.
func (r *ControlRegistry) FindButton(opID, hookID, name string) (*SemanticControl, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	for _, c := range r.items {
		if c.AriaRole != "button" {
			continue
		}
		if hookID != "" && c.HookID != hookID {
			continue
		}
		if opID != "" && c.OperationID != opID {
			continue
		}
		if name != "" && !strings.EqualFold(c.AccessibleName, name) && !strings.EqualFold(GetWindowText(c.HWND), name) {
			continue
		}
		return c, true
	}
	return nil, false
}

// FindInput locates an EDIT HWND bound to operationId + fieldName.
func (r *ControlRegistry) FindInput(opID, fieldName string) (windows.Handle, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	h, ok := r.inputID[opID+":"+fieldName]
	return h, ok
}

// FindByRoleAndName searches registered controls (optionally scoped inside a custom hookId).
func (r *ControlRegistry) FindByRoleAndName(hookID, role, name string) (*SemanticControl, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	for _, c := range r.items {
		if hookID != "" && c.HookID != hookID {
			continue
		}
		if role != "" && c.AriaRole != role {
			continue
		}
		if name != "" {
			winText := GetWindowText(c.HWND)
			if !strings.EqualFold(c.AccessibleName, name) && !strings.EqualFold(winText, name) {
				continue
			}
		}
		return c, true
	}
	return nil, false
}

// FindBadge locates a badge control bound to fieldName.
func (r *ControlRegistry) FindBadge(fieldName string) (*SemanticControl, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	for _, c := range r.items {
		if c.Kind == "badge" && c.FieldName == fieldName {
			return c, true
		}
	}
	return nil, false
}
