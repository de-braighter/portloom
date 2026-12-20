package tuie2e

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"

	"portloom.dev/portloom-tui/pkg/uiclient"
)

// ContractSimulator exposes a local HTTP witness server backed directly by orders.ui-e2e.portloom.yaml.
type ContractSimulator struct {
	Server *httptest.Server
	spec   *E2ESpec
	bundle *uiclient.ContractBundle

	mu               sync.Mutex
	variantOverrides map[string]string
	caseQueue        map[string]string
	orderState       map[string]map[string]any
	changeSetState   map[string]map[string]any
	RequestLog       []string
}

// NewContractSimulator launches an httptest.Server serving every OpenAPI route declared in ui-e2e.portloom.yaml.
func NewContractSimulator(spec *E2ESpec, bundle *uiclient.ContractBundle) *ContractSimulator {
	sim := &ContractSimulator{
		spec:             spec,
		bundle:           bundle,
		variantOverrides: map[string]string{},
		caseQueue:        map[string]string{},
		orderState:       map[string]map[string]any{},
		changeSetState:   map[string]map[string]any{},
	}
	sim.ResetState()
	sim.Server = httptest.NewServer(http.HandlerFunc(sim.handle))
	return sim
}

// Close shuts down the HTTP simulator.
func (s *ContractSimulator) Close() {
	if s.Server != nil {
		s.Server.Close()
	}
}

// ResetState clears overrides, request log, and mutated journey entities.
func (s *ContractSimulator) ResetState() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.variantOverrides = map[string]string{}
	s.caseQueue = map[string]string{}
	s.orderState = map[string]map[string]any{}
	s.changeSetState = map[string]map[string]any{}
	s.RequestLog = nil
}

// SetVariant pins the active witness variant for opID.
func (s *ContractSimulator) SetVariant(opID, variant string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if variant == "" {
		delete(s.variantOverrides, opID)
		return
	}
	s.variantOverrides[opID] = variant
}

// SetNextCase queues a switchOn case response for the next call to opID.
func (s *ContractSimulator) SetNextCase(opID, caseName string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if caseName == "" {
		delete(s.caseQueue, opID)
		return
	}
	s.caseQueue[opID] = caseName
}

// CountRequests counts how many HTTP requests were received for opID.
func (s *ContractSimulator) CountRequests(opID string) int {
	s.mu.Lock()
	defer s.mu.Unlock()
	n := 0
	for _, r := range s.RequestLog {
		if r == opID {
			n++
		}
	}
	return n
}

func (s *ContractSimulator) handle(w http.ResponseWriter, r *http.Request) {
	opID, pathParams := s.matchOperation(r.Method, r.URL.Path)
	if opID == "" {
		w.WriteHeader(http.StatusNotFound)
		_ = json.NewEncoder(w).Encode(map[string]any{"title": "Not Found", "status": 404, "detail": r.URL.Path})
		return
	}

	var body map[string]any
	if r.Body != nil {
		raw, _ := io.ReadAll(io.LimitReader(r.Body, 2<<20))
		if len(strings.TrimSpace(string(raw))) > 0 {
			_ = json.Unmarshal(raw, &body)
		}
	}

	s.mu.Lock()
	s.RequestLog = append(s.RequestLog, opID)
	witness, ok := s.spec.Witnesses.Operations[opID]
	variant := s.variantOverrides[opID]
	nextCase := s.caseQueue[opID]
	if nextCase != "" {
		delete(s.caseQueue, opID)
	}
	s.mu.Unlock()

	if !ok {
		w.WriteHeader(http.StatusNotFound)
		_ = json.NewEncoder(w).Encode(map[string]any{"title": "Missing Witness", "status": 404, "detail": opID})
		return
	}

	status := witness.Status
	if status == 0 {
		status = 200
	}
	var payload any

	if variant != "" && len(witness.Variants) > 0 {
		ex := witness.Variants[variant]
		if ex.Status != 0 {
			status = ex.Status
		}
		payload = s.spec.ResolvePayload(ex.Response)
	} else if nextCase != "" && len(witness.Cases) > 0 {
		ex := witness.Cases[nextCase]
		if ex.Status != 0 {
			status = ex.Status
		}
		payload = s.spec.ResolvePayload(ex.Response)
	} else if len(witness.Cases) > 0 {
		for _, ex := range witness.Cases {
			payload = s.spec.ResolvePayload(ex.Response)
			if ex.Status != 0 {
				status = ex.Status
			}
			break
		}
	} else {
		payload = s.spec.ResolvePayload(witness.Response)
	}

	// Persist mutated order & change-set states so follow-up refresh-data calls keep consistent state.
	s.mu.Lock()
	switch opID {
	case "getOrder":
		if cached, exists := s.orderState[pathParams["id"]]; exists {
			payload = uiclient.CloneMap(cached)
		}
	case "submitOrder", "managerApprove", "cancelOrder":
		if m, isMap := payload.(map[string]any); isMap {
			id := pathParams["id"]
			m["id"] = id
			s.orderState[id] = uiclient.CloneMap(m)
		}
	case "getChangeSet":
		if cached, exists := s.changeSetState[pathParams["id"]]; exists {
			payload = uiclient.CloneMap(cached)
		}
	case "resolveChangeSetConflict", "judgeChangeSet", "promoteChangeSet", "revertChangeSet":
		if m, isMap := payload.(map[string]any); isMap {
			id := pathParams["id"]
			// Preserve previously resolved nodes and passed gate checks across multi-step transitions.
			if prev, exists := s.changeSetState[id]; exists {
				if prevNodes, ok := prev["nodes"]; ok {
					m["nodes"] = uiclient.CloneMap(map[string]any{"v": prevNodes})["v"]
				}
				if prevChecks, ok := prev["gateChecks"]; ok {
					m["gateChecks"] = uiclient.CloneMap(map[string]any{"v": prevChecks})["v"]
				}
			}
			if opID == "resolveChangeSetConflict" {
				if nodes, ok := m["nodes"].([]any); ok {
					for _, n := range nodes {
						nm, _ := n.(map[string]any)
						if nm["nodeId"] == body["nodeId"] {
							nm["resolution"] = body["resolution"]
							nm["productionStatus"] = "resolved (merge in test)"
						}
					}
				}
			}
			if opID == "judgeChangeSet" {
				if checks, ok := m["gateChecks"].([]any); ok {
					for _, c := range checks {
						cm, _ := c.(map[string]any)
						if cm["id"] == "dry-run" {
							cm["verdict"] = "PASS"
							cm["detail"] = "clean merge against production verified"
						}
					}
				}
			}
			s.changeSetState[id] = uiclient.CloneMap(m)
		}
	}
	s.mu.Unlock()

	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("ETag", `"sim-1"`)
	w.WriteHeader(status)
	if payload != nil {
		_ = json.NewEncoder(w).Encode(payload)
	}
}

func (s *ContractSimulator) matchOperation(method, path string) (string, map[string]string) {
	for opID, spec := range s.bundle.Operations {
		if spec.Method == method && !strings.Contains(spec.Path, "{") && spec.Path == path {
			return opID, map[string]string{}
		}
	}
	for opID, spec := range s.bundle.Operations {
		if spec.Method != method || !strings.Contains(spec.Path, "{") {
			continue
		}
		sp := strings.Split(strings.Trim(spec.Path, "/"), "/")
		pp := strings.Split(strings.Trim(path, "/"), "/")
		if len(sp) != len(pp) {
			continue
		}
		params := map[string]string{}
		matched := true
		for i := range sp {
			if strings.HasPrefix(sp[i], "{") && strings.HasSuffix(sp[i], "}") {
				params[sp[i][1:len(sp[i])-1]] = pp[i]
			} else if sp[i] != pp[i] {
				matched = false
				break
			}
		}
		if matched {
			return opID, params
		}
	}
	return "", nil
}
