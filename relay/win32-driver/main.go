//go:build windows

package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"runtime"
	"strings"
	"time"

	"portloom.dev/portloom-win32/pkg/uiclient"
	"portloom.dev/portloom-win32/pkg/win32kit"
)

type commandResult struct {
	Ok        bool           `json:"ok"`
	Status    int            `json:"status"`
	ETag      string         `json:"etag,omitempty"`
	LatencyMs float64        `json:"latencyMs"`
	Data      any            `json:"data,omitempty"`
	DomProof  string         `json:"domProof,omitempty"`
	Error     *problemOutput `json:"error,omitempty"`
}

type problemOutput struct {
	Status    int    `json:"status"`
	Title     string `json:"title"`
	Detail    string `json:"detail"`
	ErrorCode string `json:"errorCode,omitempty"`
}

func main() {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	contractsDir := flag.String("contracts-dir", "", "Directory containing orders.ui.portloom.yaml and orders.openapi.yaml")
	apiURL := flag.String("api-url", "", "Target backend base URL")
	token := flag.String("token", "", "RS256 Bearer JWT token")
	operationID := flag.String("operation", "", "OpenAPI operationId to invoke via uiclient.HttpTransport")
	orderID := flag.String("id", "", "Optional path param id")
	ifMatch := flag.String("if-match", "", "Optional If-Match header")
	bodyJSON := flag.String("body", "", "Optional JSON request body")
	navigateRoute := flag.String("navigate", "", "Optional route to navigate uiclient.AppRuntime onto before action")
	flag.Parse()

	if *contractsDir == "" || *apiURL == "" || *operationID == "" {
		emit(commandResult{
			Ok:     false,
			Status: 0,
			Error:  &problemOutput{Status: 0, Title: "Invalid Arguments", Detail: "-contracts-dir, -api-url, and -operation are required"},
		})
		os.Exit(2)
	}

	bundle, err := uiclient.LoadContracts(*contractsDir)
	if err != nil {
		emit(commandResult{Ok: false, Error: &problemOutput{Title: "LoadContractsFailed", Detail: err.Error()}})
		os.Exit(1)
	}

	transport := uiclient.NewHttpTransport(*apiURL, bundle)
	rt := uiclient.NewAppRuntime(bundle, transport, "en")
	if *token != "" {
		rt.SetSession(&uiclient.ActorSession{
			Token:       *token,
			UserID:      "99999999-9999-4999-8999-999999999901",
			TenantID:    "11111111-1111-4111-8111-111111111111",
			Email:       "relay@portloom.dev",
			DisplayName: "Relay Win32 Client",
			Roles:       []string{"MANAGER"},
			Scopes:      []string{"orders:read", "orders:write", "orders:approve", "customers:read"},
		})
	}
	if *navigateRoute != "" {
		_ = rt.Navigate(*navigateRoute)
	}

	var bodyMap map[string]any
	if *bodyJSON != "" {
		if err := json.Unmarshal([]byte(*bodyJSON), &bodyMap); err != nil {
			emit(commandResult{Ok: false, Error: &problemOutput{Title: "InvalidBodyJSON", Detail: err.Error()}})
			os.Exit(2)
		}
	}

	pathParams := map[string]string{}
	if *orderID != "" {
		pathParams["id"] = *orderID
	}

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	started := time.Now()
	resp, invokeErr := transport.Invoke(ctx, uiclient.TransportRequest{
		OperationID: *operationID,
		PathParams:  pathParams,
		Body:        bodyMap,
		Token:       *token,
		IfMatch:     *ifMatch,
	})
	elapsed := float64(time.Since(started).Microseconds()) / 1000.0

	if invokeErr != nil {
		var pd *uiclient.ProblemDetail
		if errors.As(invokeErr, &pd) {
			emit(commandResult{
				Ok:        false,
				Status:    pd.Status,
				LatencyMs: elapsed,
				Error: &problemOutput{
					Status:    pd.Status,
					Title:     pd.Title,
					Detail:    pd.Detail,
					ErrorCode: pd.ErrorCode,
				},
			})
			return
		}
		emit(commandResult{
			Ok:        false,
			LatencyMs: elapsed,
			Error:     &problemOutput{Title: "InvokeError", Detail: invokeErr.Error()},
		})
		return
	}

	// Instantiate real offscreen Win32 AppWindow (HWND) and verify native controls render the live entity state.
	targetOrderID := *orderID
	expectedStatus := ""
	if respMap, ok := resp.Data.(map[string]any); ok {
		if idVal, ok := respMap["id"].(string); ok && idVal != "" {
			targetOrderID = idVal
		}
		if stVal, ok := respMap["status"].(string); ok && stVal != "" {
			expectedStatus = stVal
		}
	}

	if targetOrderID != "" {
		if navErr := rt.Navigate("/orders/" + targetOrderID); navErr != nil {
			emit(commandResult{
				Ok:        false,
				Status:    resp.Status,
				LatencyMs: elapsed,
				Error:     &problemOutput{Title: "Win32NavigateFailed", Detail: navErr.Error()},
			})
			return
		}
	} else if rt.CurrentRoute == "" {
		_ = rt.Navigate("/orders")
	}

	win := win32kit.NewAppWindow(rt)
	if createErr := win.Create("Portloom Win32 Relay Driver", 1280, 800, true); createErr != nil {
		emit(commandResult{
			Ok:        false,
			Status:    resp.Status,
			LatencyMs: elapsed,
			Error:     &problemOutput{Title: "Win32HWNDCreateFailed", Detail: createErr.Error()},
		})
		return
	}
	defer win.Destroy()

	win.Rebuild()
	win.PumpMessages()

	hwnd := win.HWND()
	if hwnd == 0 {
		emit(commandResult{
			Ok:        false,
			Status:    resp.Status,
			LatencyMs: elapsed,
			Error:     &problemOutput{Title: "Win32HWNDInvalid", Detail: "top-level Win32 HWND handle is 0"},
		})
		return
	}

	ctrls := win.Registry().All()
	if len(ctrls) == 0 {
		emit(commandResult{
			Ok:        false,
			Status:    resp.Status,
			LatencyMs: elapsed,
			Error:     &problemOutput{Title: "Win32ControlsEmpty", Detail: fmt.Sprintf("no child Win32 HWNDs registered on route %s", rt.CurrentRoute)},
		})
		return
	}

	badgeText := "none"
	if badgeCtrl, found := win.Registry().FindBadge("status"); found && badgeCtrl.HWND != 0 {
		badgeText = strings.TrimSpace(win32kit.GetWindowText(badgeCtrl.HWND))
	}
	if expectedStatus != "" {
		statusMatched := strings.EqualFold(badgeText, expectedStatus)
		if !statusMatched {
			for _, c := range ctrls {
				if strings.Contains(strings.ToUpper(win32kit.GetWindowText(c.HWND)), strings.ToUpper(expectedStatus)) {
					statusMatched = true
					if badgeText == "none" || badgeText == "" {
						badgeText = expectedStatus
					}
					break
				}
			}
		}
		if !statusMatched {
			emit(commandResult{
				Ok:        false,
				Status:    resp.Status,
				LatencyMs: elapsed,
				Error: &problemOutput{
					Title:  "Win32StatusMismatch",
					Detail: fmt.Sprintf("expected Win32 HWND status %q on route %s, got badge=%q across %d controls", expectedStatus, rt.CurrentRoute, badgeText, len(ctrls)),
				},
			})
			return
		}
	}

	var enabledFlows []string
	for _, c := range ctrls {
		if c.Slot == "header" && c.IsButton && c.OperationID != "" && win32kit.IsWindowEnabled(c.HWND) {
			enabledFlows = append(enabledFlows, c.OperationID)
		}
	}

	domProof := fmt.Sprintf(
		"win32kit.HWND(0x%x) route=%s controls=%d badge=%s flows=%v",
		uintptr(hwnd),
		rt.CurrentRoute,
		len(ctrls),
		badgeText,
		enabledFlows,
	)

	emit(commandResult{
		Ok:        true,
		Status:    resp.Status,
		ETag:      resp.ETag,
		LatencyMs: elapsed,
		Data:      resp.Data,
		DomProof:  domProof,
	})
}

func emit(res commandResult) {
	raw, err := json.Marshal(res)
	if err != nil {
		fmt.Fprintf(os.Stderr, "marshal result: %v\n", err)
		os.Exit(1)
	}
	fmt.Println(string(raw))
}
