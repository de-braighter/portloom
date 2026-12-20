package testcontrol

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"portloom.dev/portloom-go/pkg/core"
	"portloom.dev/portloom-go/pkg/runtime"
	"portloom.dev/portloom-go/pkg/spec"
)

// Server exposes the isolated /__portloom/* test-control HTTP server
// (never mounted on the public application port), matching PortloomTestControlServer.java 1:1.
type Server struct {
	mu             sync.Mutex
	engine         *runtime.Engine
	clock          *runtime.MutableControlClock
	subDispatcher  *runtime.SubscriptionDispatcher
	timerDispatch  *runtime.TimerDispatcher
	resetFn        func(ctx context.Context) error
	httpServer     *http.Server
	listener       net.Listener
	drainedOutbox  map[string]bool
	drainedDLQ     map[string]bool
	seenInjectKeys map[string]bool
}

// NewServer constructs a TestControl Server.
func NewServer(
	engine *runtime.Engine,
	clock *runtime.MutableControlClock,
	resetFn func(ctx context.Context) error,
) *Server {
	s := &Server{
		engine:         engine,
		clock:          clock,
		subDispatcher:  runtime.NewSubscriptionDispatcher(engine),
		timerDispatch:  runtime.NewTimerDispatcher(engine),
		resetFn:        resetFn,
		drainedOutbox:  make(map[string]bool),
		drainedDLQ:     make(map[string]bool),
		seenInjectKeys: make(map[string]bool),
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/__portloom/clock/advance", s.handleClockAdvance)
	mux.HandleFunc("/__portloom/channels/inject", s.handleChannelInject)
	mux.HandleFunc("/__portloom/channels/drain", s.handleChannelDrain)
	mux.HandleFunc("/__portloom/reset", s.handleReset)
	s.httpServer = &http.Server{Handler: mux}
	return s
}

// Start binds and serves on host:port (port 0 chooses a free ephemeral port).
func (s *Server) Start(host string, port int) error {
	ln, err := net.Listen("tcp", fmt.Sprintf("%s:%d", host, port))
	if err != nil {
		return err
	}
	s.listener = ln
	go func() {
		_ = s.httpServer.Serve(ln)
	}()
	return nil
}

// BaseURL returns the listening http://host:port URL.
func (s *Server) BaseURL() string {
	if s.listener == nil {
		return ""
	}
	return "http://" + s.listener.Addr().String()
}

// Close gracefully stops the test-control server.
func (s *Server) Close() error {
	if s.httpServer == nil {
		return nil
	}
	return s.httpServer.Close()
}

func (s *Server) handleClockAdvance(w http.ResponseWriter, r *http.Request) {
	if !requirePost(w, r) {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	ctx := r.Context()
	if err := s.relayOutboxToQuiescence(ctx); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	body, err := readBodyMap(r)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	rawDuration, _ := body["duration"].(string)
	if strings.TrimSpace(rawDuration) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "Missing 'duration' ISO-8601 string"})
		return
	}
	delta, err := spec.ParseISODuration(rawDuration)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	if s.clock == nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": "Runtime Clock is not a MutableControlClock"})
		return
	}

	target := s.clock.Now().Add(delta)
	firedTimers := make([]string, 0)
	for safety := 0; safety < 256; safety++ {
		due, err := s.engine.Timers.FindDue(ctx, target)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
			return
		}
		if len(due) == 0 {
			break
		}
		earliest := due[0].DueAt
		for _, t := range due[1:] {
			if t.DueAt.Before(earliest) {
				earliest = t.DueAt
			}
		}
		s.clock.Set(earliest)
		fired, err := s.timerDispatch.FireDueTimers(ctx, earliest)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
			return
		}
		firedTimers = append(firedTimers, fired...)
		if err := s.relayOutboxToQuiescence(ctx); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
			return
		}
	}
	s.clock.Set(target)
	if err := s.relayOutboxToQuiescence(ctx); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"now":         s.clock.Now().UTC().Format(time.RFC3339Nano),
		"firedTimers": firedTimers,
	})
}

func (s *Server) handleChannelInject(w http.ResponseWriter, r *http.Request) {
	if !requirePost(w, r) {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	ctx := r.Context()
	if err := s.relayOutboxToQuiescence(ctx); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	body, err := readBodyMap(r)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	channel, _ := body["channel"].(string)
	eventType, _ := body["eventType"].(string)
	if strings.TrimSpace(channel) == "" || strings.TrimSpace(eventType) == "" {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": "Fields 'channel' and 'eventType' are required"})
		return
	}
	eventID, _ := body["eventId"].(string)
	if strings.TrimSpace(eventID) == "" {
		eventID = uuid.NewString()
	}
	payloadMap, _ := body["payload"].(map[string]any)
	if payloadMap == nil {
		payloadMap = map[string]any{}
	}

	dedupeKey := channel + "::" + eventType + "::" + eventID
	alreadySeen := s.seenInjectKeys[dedupeKey]
	s.seenInjectKeys[dedupeKey] = true

	orderingKey := eventID
	if idVal, ok := payloadMap["id"]; ok && idVal != nil {
		orderingKey = fmt.Sprint(idVal)
	}
	env := core.EventEnvelope{
		EventID:       eventID,
		EventType:     eventType,
		Channel:       channel,
		OrderingKey:   orderingKey,
		CorrelationID: uuid.NewString(),
		OccurredAt:    s.clock.Now(),
		Payload:       payloadMap,
	}
	handled, err := s.subDispatcher.Dispatch(ctx, env)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	if err := s.relayOutboxToQuiescence(ctx); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"accepted":     true,
		"deduplicated": alreadySeen || handled == 0,
		"handled":      handled,
	})
}

func (s *Server) handleChannelDrain(w http.ResponseWriter, r *http.Request) {
	if !requirePost(w, r) {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	ctx := r.Context()
	if err := s.relayOutboxToQuiescence(ctx); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}
	body, err := readBodyMap(r)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]any{"error": err.Error()})
		return
	}
	filterChannel, _ := body["channel"].(string)

	var candidates []core.EventEnvelope
	if strings.TrimSpace(filterChannel) == "" {
		candidates, err = s.engine.Outbox.AllEvents(ctx)
	} else {
		candidates, err = s.engine.Outbox.EventsOnChannel(ctx, filterChannel)
	}
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
		return
	}

	drainedMessages := make([]map[string]any, 0)
	for _, env := range candidates {
		if !s.drainedOutbox[env.EventID] {
			s.drainedOutbox[env.EventID] = true
			drainedMessages = append(drainedMessages, s.toWireMessage(env))
		}
	}

	drainedDLQ := make([]map[string]any, 0)
	for _, chName := range s.resolveChannels(filterChannel) {
		dlqs, err := s.engine.Outbox.DeadLetters(ctx, chName)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
			return
		}
		for _, env := range dlqs {
			if !s.drainedDLQ[env.EventID] {
				s.drainedDLQ[env.EventID] = true
				drainedDLQ = append(drainedDLQ, s.toWireMessage(env))
			}
		}
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"messages":    drainedMessages,
		"deadLetters": drainedDLQ,
	})
}

func (s *Server) handleReset(w http.ResponseWriter, r *http.Request) {
	if !requirePost(w, r) {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()

	if s.resetFn != nil {
		if err := s.resetFn(r.Context()); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]any{"error": err.Error()})
			return
		}
	}
	if s.clock != nil {
		s.clock.Reset()
	}
	s.drainedOutbox = make(map[string]bool)
	s.drainedDLQ = make(map[string]bool)
	s.seenInjectKeys = make(map[string]bool)
	writeJSON(w, http.StatusOK, map[string]any{"reset": true})
}

func (s *Server) relayOutboxToQuiescence(ctx context.Context) error {
	for safety := 0; safety < 64; safety++ {
		pending, err := s.engine.Outbox.Pending(ctx)
		if err != nil {
			return err
		}
		if len(pending) == 0 {
			return nil
		}
		for _, msg := range pending {
			if err := s.engine.Outbox.MarkPublished(ctx, msg.Envelope.EventID); err != nil {
				return err
			}
			key := msg.Envelope.Channel + "::" + msg.Envelope.EventType + "::" + msg.Envelope.EventID
			s.seenInjectKeys[key] = true
			if _, err := s.subDispatcher.Dispatch(ctx, msg.Envelope); err != nil {
				return err
			}
		}
	}
	return nil
}

func (s *Server) resolveChannels(filterChannel string) []string {
	if strings.TrimSpace(filterChannel) != "" {
		return []string{filterChannel}
	}
	seen := make(map[string]bool)
	var out []string
	for name := range s.engine.Document.Extension.Channels {
		if !seen[name] {
			seen[name] = true
			out = append(out, name)
		}
	}
	for _, mt := range s.engine.Document.Extension.Triggers.Messages {
		if mt.DeadLetterChannel != "" && !seen[mt.DeadLetterChannel] {
			seen[mt.DeadLetterChannel] = true
			out = append(out, mt.DeadLetterChannel)
		}
	}
	return out
}

func (s *Server) toWireMessage(env core.EventEnvelope) map[string]any {
	envelopeFormat := "cloudevents-1.0"
	if ch, ok := s.engine.Document.Extension.Channels[env.Channel]; ok && ch.Envelope != "" {
		envelopeFormat = ch.Envelope
	}
	cloud := map[string]any{}
	if envelopeFormat == "cloudevents-1.0" {
		cloud["specversion"] = "1.0"
		cloud["id"] = env.EventID
		cloud["type"] = env.EventType
		cloud["source"] = "urn:portloom:channel:" + env.Channel
		cloud["time"] = env.OccurredAt.UTC().Format(time.RFC3339Nano)
		if env.OrderingKey != "" {
			cloud["partitionkey"] = env.OrderingKey
		}
	}
	var payload any = env.Payload
	if payload == nil {
		payload = map[string]any{}
	}
	return map[string]any{
		"eventId":     env.EventID,
		"channel":     env.Channel,
		"eventType":   env.EventType,
		"orderingKey": env.OrderingKey,
		"occurredAt":  env.OccurredAt.UTC().Format(time.RFC3339Nano),
		"envelope":    cloud,
		"payload":     payload,
	}
}

func requirePost(w http.ResponseWriter, r *http.Request) bool {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, map[string]any{"error": "Method Not Allowed"})
		return false
	}
	return true
}

func readBodyMap(r *http.Request) (map[string]any, error) {
	if r.Body == nil {
		return map[string]any{}, nil
	}
	raw, err := io.ReadAll(r.Body)
	if err != nil {
		return nil, err
	}
	if len(bytes.TrimSpace(raw)) == 0 {
		return map[string]any{}, nil
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, err
	}
	if out == nil {
		return map[string]any{}, nil
	}
	return out, nil
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}
