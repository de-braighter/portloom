//go:build windows

package main

import (
	"flag"
	"fmt"
	"os"
	"path/filepath"

	"portloom.dev/portloom-win32/pkg/uiclient"
	"portloom.dev/portloom-win32/pkg/win32kit"
)

func resolveDefaultContractsDir() string {
	relContracts := filepath.Join("ui", "examples", "orders-ui", "contracts")
	candidates := []string{
		filepath.Join("..", relContracts),
		relContracts,
		filepath.Join("..", "..", "..", relContracts),
	}
	if exe, err := os.Executable(); err == nil {
		exeDir := filepath.Dir(exe)
		candidates = append([]string{
			filepath.Join(exeDir, "contracts"),
			filepath.Join(exeDir, "..", relContracts),
			filepath.Join(exeDir, "..", "..", relContracts),
		}, candidates...)
	}
	for _, c := range candidates {
		if _, err := os.Stat(filepath.Join(c, "orders.ui.portloom.yaml")); err == nil {
			return filepath.Clean(c)
		}
	}
	return filepath.Join("..", relContracts)
}

func main() {
	transportMode := flag.String("transport", "mock", "Transport adapter: mock | http")
	apiURL := flag.String("api-url", "http://localhost:8080", "Live backend base URL when --transport=http")
	locale := flag.String("locale", "en", "Initial UI locale: en | de")
	route := flag.String("route", "/login", "Initial route: /login | /help | /orders | /customers | /composer/panel-chips")
	contractsDir := flag.String("contracts-dir", resolveDefaultContractsDir(), "Directory containing orders.ui.portloom.yaml")
	demoActor := flag.Bool("demo-login", false, "Pre-authenticate as demo Manager when launching directly onto /orders or /composer/panel-chips")
	flag.Parse()

	bundle, err := uiclient.LoadContracts(*contractsDir)
	if err != nil {
		fmt.Fprintf(os.Stderr, "Failed to load Portloom contracts: %v\n", err)
		os.Exit(1)
	}

	mockTr := uiclient.NewInMemoryMockTransport(bundle)
	httpTr := uiclient.NewHttpTransport(*apiURL, bundle)
	var active uiclient.Transport = mockTr
	if *transportMode == "http" {
		active = httpTr
	}

	rt := uiclient.NewAppRuntime(bundle, active, *locale)
	if *demoActor || (*route != "/login" && *route != "/help") {
		rt.SetSession(&uiclient.ActorSession{
			Token:       "demo-jwt-direct",
			UserID:      "99999999-9999-4999-8999-999999999901",
			TenantID:    "88888888-8888-4888-8888-888888888801",
			Email:       "admin@portloom.dev",
			DisplayName: "Alex Mercer",
			Roles:       []string{"MANAGER"},
			Scopes:      []string{"orders:read", "orders:write", "orders:approve", "customers:read"},
		})
	}
	_ = rt.Navigate(*route)

	win := win32kit.NewAppWindow(rt)
	win.OnToggleTransport = func() string {
		if rt.Transport == mockTr {
			rt.Transport = httpTr
		} else {
			rt.Transport = mockTr
		}
		_ = rt.RefreshData()
		return rt.Transport.Name()
	}

	if err := win.Create("Portloom Orders — Native Win32 Desktop", 1380, 880, false); err != nil {
		fmt.Fprintf(os.Stderr, "Failed to create Win32 window: %v\n", err)
		os.Exit(1)
	}
	defer win.Destroy()
	win.RunLoop()
}
