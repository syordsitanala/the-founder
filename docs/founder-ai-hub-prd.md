# The Founder AI Hub

## Product brief

The Founder AI Hub positions The Founder as the product and Syord as the enabling technology platform. The first release turns the existing isolated chatbot into a complete advisor presence with a clear identity, methodology, product portfolio, evidence layer, and research surface.

## Goals

- Make visitors understand who The Founder is, what he builds, and how he thinks within one screen.
- Make AI conversation the primary conversion action.
- Establish stable, portable URLs that work on both the shared Syord domain and a future custom domain.
- Present trading systems responsibly. Performance pages must label datasets and avoid implied guarantees.
- Make The Founder the first tenant of a reusable advisor platform.

## Information architecture

| Shared domain | Custom domain | Purpose |
| --- | --- | --- |
| `/founder` | `/` | Identity, positioning, methodology, primary CTA |
| `/founder/chat` | `/chat` | Timmy AI trading terminal |
| `/founder/robots` | `/robots` | Robot portfolio |
| `/founder/robots/:slug` | `/robots/:slug` | Robot details and evidence |
| `/founder/performance` | `/performance` | Dataset-aware performance explorer |
| `/founder/research` | `/research` | Research and authority layer |
| `/founder/about` | `/about` | Profile and working principles |

The browser route `/chat/founder` permanently redirects to `/founder/chat`. The
slug `founder` is the single canonical form — no other brand variant is served.

## Release scope

### Phase 1

- Responsive The Founder landing page
- Timmy AI terminal using the existing streaming and Brain services
- Interactive "How The Founder Thinks" methodology
- Tenant registry and hostname resolution
- Legacy route redirects

### Phase 2

- Robot portfolio and representative detail pages: Gold Momentum (`/robots/gold-momentum`) and Martingale Trailing (`/robots/martingale-trailing`).
- Structured strategy, market, timeframe, entry, exit, martingale recovery, and risk fields.

### Phase 3

- Performance methodology and dataset schema
- Clearly marked illustrative state until verified datasets are connected

### Phase 4

- Research index and topic framework
- About page and platform attribution

## UX principles

- The Founder is always the dominant brand. "Powered by Syord" is supporting attribution.
- The visual language resembles a disciplined research terminal, not a generic SaaS dashboard.
- Data provenance appears before performance numbers.
- Mobile navigation and chat remain usable without relying on hover.
- Motion respects `prefers-reduced-motion`.

## Technical architecture

`src/config/tenants.js` is the source of truth for tenant identity, domains, public root, and canonical API path. `tenantResolver` attaches tenant context from either a shared path namespace or a configured hostname. `tenantPageRoutes` maps a small allowlist of product routes to static tenant pages, preventing arbitrary file access.

The Founder's canonical API is `/api/tenants/founder`; `/api/chat/founder` remains as a compatibility alias. Both mounts use the same controllers and Firestore collection, so no chat or knowledge logic is duplicated.

Custom domains are configured through a comma-separated `FOUNDER_DOMAINS` environment variable. On those hosts the router serves root-relative product URLs. Static assets use the platform-neutral `/tenants/founder/assets` path.

## Security and operations

- Chat streaming and model discovery are public product endpoints.
- Brain read/write/delete operations require `FOUNDER_ADMIN_TOKEN` through `x-founder-admin-token` or a bearer token.
- The browser keeps an entered admin token in `sessionStorage`, not persistent storage.
- Rendered AI Markdown is sanitized before DOM insertion.
- Uploads are constrained by type and a 15 MB declared/decoded size limit.
- Local service-account files are excluded from Docker build context.

## Success criteria

- All canonical and custom-domain route mappings return the intended page.
- Legacy routes redirect without retaining the old chatbot identity.
- A visitor can start a suggested prompt and receive streamed output.
- Navigation works at desktop and mobile widths.
- No performance figure is presented as verified without dataset metadata.
- Existing unit tests and the application startup smoke test pass.

## Next data integrations

- Replace illustrative robot records with The Founder-approved strategy specifications.
- Connect immutable backtest datasets and add equity/drawdown visualizations.
- Add authenticated conversation persistence and user isolation.
- Add tenant-scoped Firestore collections and administration roles before onboarding a second advisor.
- Add a simulator only after strategy disclosure and market-data licensing boundaries are agreed.
