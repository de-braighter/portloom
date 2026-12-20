export const SITE_MESSAGES: Record<string, string> = {
  'nav.manifesto': 'Manifesto',
  'nav.quickstart': 'Quickstart',
  'nav.primitives': 'Primitives',
  'nav.stacks': 'Stacks',
  'nav.reference': 'Schema Reference',
  'nav.playground': 'Playground',
  'nav.contact': 'Contact',

  'home.pageTitle': 'Portloom — Declare topology. Write only the delta.',
  'playground.pageTitle': 'Live YAML Playground — Portloom',
  'contact.pageTitle': 'Contact Us — Portloom',

  'manifesto.pageTitle': 'The Portloom Manifesto',
  'manifesto.hero.title': "Why AI Doesn't Need Faster Shovels — It Needs Compressed Architecture",
  'manifesto.hero.subtitle': 'Entropy reduction over token inflation. How 4 backend primitives, 4 UI primitives, and pure hexagonal delta hooks eliminate the 90% low-code cliff.',

  'quickstart.pageTitle': '5-Minute Quickstart',
  'quickstart.hero.title': '5-Minute Quickstart',
  'quickstart.hero.subtitle': 'From an empty directory to OpenAPI 3.1 + x-portloom, pure delta hooks, a live UI, and synthesized E2E verification.',

  'primitives.pageTitle': 'The 4+4+Witness Architecture',
  'primitives.hero.title': 'The 4+4+Witness Architecture',
  'primitives.hero.subtitle': 'Four backend primitives, four UI primitives, four witness-based E2E primitives, deterministic macro desugaring, and a strict boundary between YAML and code.',

  'stacks.pageTitle': 'Polyglot Runtimes & UI Skinning',
  'stacks.hero.title': 'Polyglot Runtimes & UI Skinning',
  'stacks.hero.subtitle': 'The 5×7 Polyglot Matrix (35/35 PASS): Java 21, Go 1.26, Rust, Python 3.13+ & Node.js 24 backends paired with Angular 19, React 19, Vue 3, Win32 HWND, Terminal TUI, and Headless MCP AI-Agent — all from the exact same YAML contracts.',

  'reference.pageTitle': 'Normative Schema Reference',
  'reference.hero.title': 'Normative Schema Reference',
  'reference.hero.subtitle': 'Every $def, property, type, constraint, and canonical URL generated directly from schemas/v1/*.schema.json.',

  'feedback.title': 'Questions, runtime requests, or example ideas?',
  'feedback.submit': 'Record feedback (Browser Twin)',
  'feedback.field.email': 'Your email',
  'feedback.field.emailPlaceholder': 'engineer@example.com',
  'feedback.field.topic': 'Topic',
  'feedback.field.message': 'Message',
  'feedback.field.messagePlaceholder': 'Tell us which runtime adapter, schema detail, or playground preset would help most.',
  'feedback.toastSuccess': 'Feedback recorded locally via Portloom BrowserMockAdapter — zero backend required.',

  'cta.backShowroom': '← Back to Home',
  'cta.tryPlayground': 'Open Live YAML Playground →',
  'cta.readManifesto': 'Read the Manifesto',
  'cta.quickstart': '5-Min Quickstart',
  'cta.primitives': '4+4+Witness Primitives',
  'cta.stacks': 'Polyglot Runtimes & Skinning',
  'cta.reference': 'Schema Reference',
  'cta.contact': 'Contact Us',
};

export function translateSiteEn(key: string): string {
  return SITE_MESSAGES[key] ?? key;
}
