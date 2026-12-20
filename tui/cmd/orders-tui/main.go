package main

import (
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"portloom.dev/portloom-tui/pkg/tuikit"
	"portloom.dev/portloom-tui/pkg/uiclient"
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

func normalizeStartRoute(route string) string {
	trimmed := strings.TrimSpace(route)
	if trimmed == "/composer" || trimmed == "/composer/" {
		return "/composer/panel-chips"
	}
	return trimmed
}

func needsDemoAuth(route string) bool {
	return route != "/login" && route != "/help"
}

func main() {
	apiURL := flag.String("api", "", "Live backend base URL (e.g. http://localhost:8080); defaults to InMemoryMockTransport")
	transportMode := flag.String("transport", "mock", "Transport adapter: mock | http")
	locale := flag.String("locale", "en", "Initial UI locale: en | de")
	route := flag.String("route", "/login", "Initial route: /login | /help | /orders | /customers | /composer/panel-chips")
	contractsDir := flag.String("contracts-dir", resolveDefaultContractsDir(), "Directory containing orders.ui.portloom.yaml")
	demoLogin := flag.Bool("demo-login", false, "Pre-authenticate as demo Manager when launching directly onto protected routes")
	anonymous := flag.Bool("anonymous", false, "Keep session anonymous even on protected routes (to inspect redirect behavior)")
	dumpScreen := flag.String("dump-screen", "", "Render the given route once to stdout and exit (e.g. -dump-screen /composer)")
	plain := flag.Bool("plain", false, "Emit plain Unicode frame without ANSI escape codes in -dump-screen mode")
	width := flag.Int("width", 120, "Terminal width for -dump-screen mode")
	height := flag.Int("height", 40, "Terminal height for -dump-screen mode")
	flag.Parse()

	bundle, err := uiclient.LoadContracts(*contractsDir)
	if err != nil {
		fmt.Fprintf(os.Stderr, "Failed to load Portloom contracts: %v\n", err)
		os.Exit(1)
	}

	mockTr := uiclient.NewInMemoryMockTransport(bundle)
	liveURL := *apiURL
	if liveURL == "" && *transportMode == "http" {
		liveURL = "http://localhost:8080"
	}
	var httpTr *uiclient.HttpTransport
	var active uiclient.Transport = mockTr
	if liveURL != "" {
		httpTr = uiclient.NewHttpTransport(liveURL, bundle)
		active = httpTr
	}

	rt := uiclient.NewAppRuntime(bundle, active, *locale)

	targetRoute := *route
	if *dumpScreen != "" {
		targetRoute = *dumpScreen
	}
	targetRoute = normalizeStartRoute(targetRoute)

	if !*anonymous && (*demoLogin || needsDemoAuth(targetRoute)) {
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
	_ = rt.Navigate(targetRoute)

	if *dumpScreen != "" {
		app := tuikit.NewTUIApp(rt, *width, *height)
		app.Render()
		if *plain {
			fmt.Println(app.Screen.PlainText())
		} else {
			fmt.Println(app.Screen.RenderANSI())
		}
		return
	}

	w, h := tuikit.TerminalSize()
	app := tuikit.NewTUIApp(rt, w, h)
	if httpTr != nil {
		app.OnToggleTransport = func() string {
			if rt.Transport == mockTr {
				rt.Transport = httpTr
			} else {
				rt.Transport = mockTr
			}
			_ = rt.RefreshData()
			return rt.Transport.Name()
		}
	}

	termState, err := tuikit.EnableRawTerminal()
	if err != nil {
		fmt.Fprintf(os.Stderr, "Interactive terminal unavailable (%v). Use -dump-screen /composer or -dump-screen /orders.\n", err)
		os.Exit(1)
	}
	defer termState.Restore()

	// Enter alternate screen buffer & hide cursor; restore cleanly on exit.
	fmt.Print("\x1b[?1049h\x1b[?25l")
	defer fmt.Print("\x1b[?25h\x1b[?1049l\x1b[0m")

	draw := func() {
		nw, nh := tuikit.TerminalSize()
		app.Resize(nw, nh)
		fmt.Print("\x1b[H")
		fmt.Print(app.Screen.RenderANSI())
	}
	draw()

	buf := make([]byte, 64)
	var pending []byte
	for !app.QuitRequested {
		n, err := os.Stdin.Read(buf)
		if err != nil || n == 0 {
			break
		}
		pending = append(pending, buf[:n]...)
		for len(pending) > 0 {
			ev, consumed := tuikit.DecodeKeyInput(pending)
			if consumed == 0 {
				break
			}
			pending = pending[consumed:]
			app.HandleKey(ev)
			if app.QuitRequested {
				break
			}
		}
		if !app.QuitRequested {
			draw()
		}
	}
}
