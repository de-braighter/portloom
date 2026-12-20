package uiclient

import (
	"fmt"
	"regexp"
	"strings"
)

// ENMessages mirrors ui/examples/orders-ui/src/app/i18n.ts 1:1.
var ENMessages = map[string]string{
	"nav.orders":    "Orders",
	"nav.customers": "Customers",
	"nav.composer":  "Composer · Pages",
	"nav.help":      "Help & Privacy",

	"login.pageTitle":              "Sign in",
	"login.welcome.title":          "Portloom Order Workbench",
	"login.welcome.subtitle":       "Four orthogonal UI primitives driven straight from OpenAPI 3.1.",
	"login.credentials.heading":    "Sign in to your workspace",
	"login.credentials.submit":     "Continue",
	"login.field.email":            "Work email",
	"login.field.emailPlaceholder": "admin@portloom.dev or mfa@portloom.dev",
	"login.field.password":         "Password",
	"login.mfa.instructions":       "Enter the 6-digit verification code from your authenticator app (demo code: 123456).",
	"login.mfa.codeLabel":          "Verification code",
	"login.mfa.codePlaceholder":    "123456",
	"login.mfa.verify":             "Verify & sign in",
	"login.helpAndPrivacy":         "Help guide, FAQ & privacy notice",

	"help.pageTitle":           "Help & Support",
	"help.hero.title":          "Help Center & Architecture Guide",
	"help.hero.subtitle":       "Learn how orders move through the contract-governed state machine.",
	"help.contactForm.title":   "Ask the operations team",
	"help.contactForm.send":    "Send question",
	"help.contactForm.thankYou": "Thank you! Your support ticket has been recorded.",
	"help.backToLogin":         "Back to sign in",
	"help.openOrders":          "Open orders workspace",

	"customer.field.number":           "Customer No.",
	"customer.field.name":             "Company name",
	"customer.field.blocked":          "Blocked",
	"customer.field.autoApproveLimit": "Auto-approve limit",
	"customer.masterData":             "Master data",
	"customer.recentOrders":           "Recent orders",
	"customers.list.pageTitle":        "Customers",
	"customers.list.title":            "Customer directory",
	"customers.detail.pageTitle":      "Customer details",
	"customers.detail.title":          "Customer",

	"order.field.customer":   "Customer",
	"order.field.amount":     "Order total",
	"order.field.status":     "Status",
	"order.field.lines":      "Line items",
	"order.header":           "Order summary",
	"order.lines":            "Order lines",
	"order.action.submit":    "Submit order",
	"order.action.approve":   "Approve order",
	"order.action.cancel":    "Cancel order",
	"order.cancel.confirm":   "Are you sure you want to cancel this order? This action cannot be undone.",
	"orders.list.pageTitle":  "Orders",
	"orders.list.title":      "Orders",
	"orders.detail.pageTitle": "Order details",
	"orders.detail.title":    "Order",
	"orders.create.title":    "New order draft",
	"orders.create.submit":   "Create draft",
	"orders.create.success":  "Order draft created.",

	"composer.pageTitle":             "Composer · Pages",
	"composer.left.title":            "Change sets · test",
	"composer.gate.title":            "Gate · judged at test 57",
	"composer.gate.receiptTitle":     "Guarded commit plan",
	"composer.field.status":          "State",
	"composer.field.basis":           "Basis revision",
	"composer.field.writeSummary":    "Write plan",
	"composer.field.unchanged":       "Touched nodes",
	"composer.field.promotionKey":    "Idempotency key",
	"composer.action.judge":          "Judge",
	"composer.action.promote":        "Promote",
	"composer.action.revert":         "Revert…",
	"composer.action.pullProductive": "Pull from productive",
	"composer.revert.confirm":        "Drop and revert this change set from test?",
	"composer.conflictResolved":      "Node conflict resolved — press Ctrl+J (Judge) to re-evaluate the gate.",
	"composer.pulledToast":           "Synced open change sets with latest productive baseline.",
}

// DEMessages mirrors ui/examples/orders-ui/src/app/i18n.ts 1:1.
var DEMessages = map[string]string{
	"nav.orders":    "Bestellungen",
	"nav.customers": "Kunden",
	"nav.composer":  "Composer · Pages",
	"nav.help":      "Hilfe & Datenschutz",

	"login.pageTitle":              "Anmelden",
	"login.welcome.title":          "Portloom Auftrags-Workbench",
	"login.welcome.subtitle":       "Vier orthogonale UI-Primitiven direkt aus OpenAPI 3.1.",
	"login.credentials.heading":    "Im Arbeitsbereich anmelden",
	"login.credentials.submit":     "Weiter",
	"login.field.email":            "Geschäftliche E-Mail",
	"login.field.emailPlaceholder": "admin@portloom.dev oder mfa@portloom.dev",
	"login.field.password":         "Passwort",
	"login.mfa.instructions":       "Geben Sie den 6-stelligen Bestätigungscode Ihrer Authenticator-App ein (Demo: 123456).",
	"login.mfa.codeLabel":          "Bestätigungscode",
	"login.mfa.codePlaceholder":    "123456",
	"login.mfa.verify":             "Prüfen & anmelden",
	"login.helpAndPrivacy":         "Hilfe-Leitfaden, FAQ & Datenschutz",

	"help.pageTitle":           "Hilfe & Support",
	"help.hero.title":          "Hilfe-Center & Architektur-Leitfaden",
	"help.hero.subtitle":       "So durchlaufen Bestellungen die vertragsgesteuerte Zustandsmaschine.",
	"help.contactForm.title":   "Frage an das Operations-Team",
	"help.contactForm.send":    "Frage absenden",
	"help.contactForm.thankYou": "Vielen Dank! Ihr Support-Ticket wurde erfasst.",
	"help.backToLogin":         "Zurück zur Anmeldung",
	"help.openOrders":          "Zum Bestellbereich",

	"customer.field.number":           "Kundennr.",
	"customer.field.name":             "Firmenname",
	"customer.field.blocked":          "Gesperrt",
	"customer.field.autoApproveLimit": "Auto-Freigabelimit",
	"customer.masterData":             "Stammdaten",
	"customer.recentOrders":           "Aktuelle Bestellungen",
	"customers.list.pageTitle":        "Kunden",
	"customers.list.title":            "Kundenverzeichnis",
	"customers.detail.pageTitle":      "Kundendetails",
	"customers.detail.title":          "Kunde",

	"order.field.customer":   "Kunde",
	"order.field.amount":     "Bestellsumme",
	"order.field.status":     "Status",
	"order.field.lines":      "Positionen",
	"order.header":           "Bestellübersicht",
	"order.lines":            "Bestellpositionen",
	"order.action.submit":    "Bestellung einreichen",
	"order.action.approve":   "Bestellung freigeben",
	"order.action.cancel":    "Bestellung stornieren",
	"order.cancel.confirm":   "Möchten Sie diese Bestellung wirklich stornieren? Dies kann nicht rückgängig gemacht werden.",
	"orders.list.pageTitle":  "Bestellungen",
	"orders.list.title":      "Bestellungen",
	"orders.detail.pageTitle": "Bestelldetails",
	"orders.detail.title":    "Bestellung",
	"orders.create.title":    "Neuer Bestellentwurf",
	"orders.create.submit":   "Entwurf anlegen",
	"orders.create.success":  "Bestellentwurf wurde angelegt.",

	"composer.pageTitle":             "Composer · Pages",
	"composer.left.title":            "Change sets · test",
	"composer.gate.title":            "Gate · geprüft auf Test 57",
	"composer.gate.receiptTitle":     "Guarded Commit-Plan",
	"composer.field.status":          "Status",
	"composer.field.basis":           "Basis-Revision",
	"composer.field.writeSummary":    "Schreibplan",
	"composer.field.unchanged":       "Knoten",
	"composer.field.promotionKey":    "Promotion-Key",
	"composer.action.judge":          "Judge",
	"composer.action.promote":        "Promote",
	"composer.action.revert":         "Revert…",
	"composer.action.pullProductive": "Pull from productive",
	"composer.revert.confirm":        "Dieses Change-Set wirklich verwerfen?",
	"composer.conflictResolved":      "Konflikt gelöst — jetzt mit Ctrl+J (Judge) das Gate neu prüfen.",
	"composer.pulledToast":           "Offene Change-Sets auf aktuellen Produktivstand aktualisiert.",
}

// Translator resolves i18n keys for a selected locale.
type Translator struct {
	locale string
}

// NewTranslator creates a Translator defaulting to "en" unless "de" is requested.
func NewTranslator(locale string) *Translator {
	t := &Translator{locale: normalizeLocale(locale)}
	return t
}

func normalizeLocale(locale string) string {
	if strings.HasPrefix(strings.ToLower(strings.TrimSpace(locale)), "de") {
		return "de"
	}
	return "en"
}

// Locale returns the active locale code ("en" or "de").
func (t *Translator) Locale() string {
	return t.locale
}

// SetLocale switches the active locale.
func (t *Translator) SetLocale(locale string) {
	t.locale = normalizeLocale(locale)
}

func (t *Translator) table() map[string]string {
	if t.locale == "de" {
		return DEMessages
	}
	return ENMessages
}

// T resolves key or returns key verbatim when missing.
func (t *Translator) T(key string) string {
	if key == "" {
		return ""
	}
	if v, ok := t.table()[key]; ok {
		return v
	}
	return key
}

// KnownI18nKeys returns the union of all known EN and DE keys.
func KnownI18nKeys() []string {
	seen := map[string]struct{}{}
	for k := range ENMessages {
		seen[k] = struct{}{}
	}
	for k := range DEMessages {
		seen[k] = struct{}{}
	}
	return sortedKeys(seen)
}

var mustachePattern = regexp.MustCompile(`\{\{[^}]*\}\}`)

// FindTextLeaks detects raw i18n key leaks and (when checkTemplates is true) unresolved {{...}} placeholders.
func FindTextLeaks(text string, knownKeys []string, checkTemplates bool) []string {
	if strings.TrimSpace(text) == "" {
		return nil
	}
	var leaks []string
	if checkTemplates {
		for _, m := range mustachePattern.FindAllString(text, -1) {
			leaks = append(leaks, fmt.Sprintf("template leak %q in %q", m, text))
		}
	}
	trimmed := strings.TrimSpace(text)
	for _, k := range knownKeys {
		// Exact key or key appearing as standalone token (avoid matching substrings of legitimate prose).
		if trimmed == k || strings.Contains(trimmed, " "+k+" ") || strings.HasPrefix(trimmed, k+" ") || strings.HasSuffix(trimmed, " "+k) {
			leaks = append(leaks, fmt.Sprintf("i18n key leak %q in %q", k, text))
		}
	}
	return leaks
}
