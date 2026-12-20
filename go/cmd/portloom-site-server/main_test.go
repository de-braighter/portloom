package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestEmbeddedContractMatchesCanonicalSiteContract(t *testing.T) {
	canonicalPath := filepath.Join("..", "..", "..", "ui", "site", "contracts", "site.openapi.yaml")
	canonicalBytes, err := os.ReadFile(canonicalPath)
	if err != nil {
		t.Fatalf("read canonical site.openapi.yaml: %v", err)
	}
	normEmbedded := strings.ReplaceAll(string(embeddedSiteOpenAPI), "\r\n", "\n")
	normCanonical := strings.ReplaceAll(string(canonicalBytes), "\r\n", "\n")
	if normEmbedded != normCanonical {
		t.Fatalf("embedded site.openapi.yaml drifted from %s", canonicalPath)
	}
}

func TestPortloomSiteServerSummaryAndSQLiteFeedbackPersistence(t *testing.T) {
	dbFile := filepath.Join(t.TempDir(), "site-test.sqlite")
	handler, db, err := buildSiteHandler(embeddedSiteOpenAPI, "sqlite", dbFile, "http://localhost:4300")
	if err != nil {
		t.Fatalf("buildSiteHandler: %v", err)
	}
	defer db.Close()

	srv := httptest.NewServer(handler)
	defer srv.Close()

	// 1. Healthz
	healthResp, err := http.Get(srv.URL + "/api/site/healthz")
	if err != nil {
		t.Fatalf("GET healthz: %v", err)
	}
	defer healthResp.Body.Close()
	if healthResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on healthz, got %d", healthResp.StatusCode)
	}

	// 2. GET /api/site/summary
	sumResp, err := http.Get(srv.URL + "/api/site/summary")
	if err != nil {
		t.Fatalf("GET summary: %v", err)
	}
	defer sumResp.Body.Close()
	if sumResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on /api/site/summary, got %d", sumResp.StatusCode)
	}
	var sumBody map[string]any
	if decErr := json.NewDecoder(sumResp.Body).Decode(&sumBody); decErr != nil {
		t.Fatalf("decode summary: %v", decErr)
	}
	if got := int(sumBody["backendPrimitives"].(float64)); got != 4 {
		t.Fatalf("expected backendPrimitives=4, got %d", got)
	}
	if got := int(sumBody["traditionalLoc"].(float64)); got != 4500 {
		t.Fatalf("expected traditionalLoc=4500, got %d", got)
	}

	// 3. POST /api/site/feedback persists to SQLite site_feedback + portloom_outbox
	payload := `{"email":"architect@example.com","topic":"RUNTIME_ADAPTER","message":"Would love a Kotlin Ktor adapter example next!"}`
	fbResp, err := http.Post(srv.URL+"/api/site/feedback", "application/json", bytes.NewBufferString(payload))
	if err != nil {
		t.Fatalf("POST feedback: %v", err)
	}
	defer fbResp.Body.Close()
	if fbResp.StatusCode != http.StatusCreated {
		t.Fatalf("expected 201 on /api/site/feedback, got %d", fbResp.StatusCode)
	}
	var receipt struct {
		ReceiptID  string `json:"receiptId"`
		Topic      string `json:"topic"`
		ReceivedAt string `json:"receivedAt"`
	}
	if decErr := json.NewDecoder(fbResp.Body).Decode(&receipt); decErr != nil {
		t.Fatalf("decode receipt: %v", decErr)
	}
	if !strings.HasPrefix(receipt.ReceiptID, "PL-") {
		t.Fatalf("expected receiptId starting with PL-, got %q", receipt.ReceiptID)
	}
	if receipt.Topic != "RUNTIME_ADAPTER" {
		t.Fatalf("expected topic RUNTIME_ADAPTER, got %q", receipt.Topic)
	}

	var storedCount int
	if qErr := db.QueryRow("SELECT COUNT(*) FROM site_feedback").Scan(&storedCount); qErr != nil {
		t.Fatalf("query site_feedback count: %v", qErr)
	}
	if storedCount != 1 {
		t.Fatalf("expected 1 persisted row in site_feedback, got %d", storedCount)
	}

	var outboxCount int
	if qErr := db.QueryRow("SELECT COUNT(*) FROM portloom_outbox WHERE event_type = 'site.feedback.submitted.v1'").Scan(&outboxCount); qErr != nil {
		t.Fatalf("query portloom_outbox count: %v", qErr)
	}
	if outboxCount != 1 {
		t.Fatalf("expected 1 outbox event in portloom_outbox, got %d", outboxCount)
	}

	// 4. Negative guard check: whitespace-padded message < 10 non-whitespace chars -> 400 Problem Details
	badPayload := `{"email":"architect@example.com","topic":"DOCUMENTATION","message":"   short     "}`
	badResp, err := http.Post(srv.URL+"/api/site/feedback", "application/json", bytes.NewBufferString(badPayload))
	if err != nil {
		t.Fatalf("POST invalid feedback: %v", err)
	}
	defer badResp.Body.Close()
	if badResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 on whitespace-short message, got %d", badResp.StatusCode)
	}
}
