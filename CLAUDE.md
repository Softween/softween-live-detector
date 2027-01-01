# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Real-time website uptime monitoring and public status page platform. Monitors HTTP/TCP/DNS/PING endpoints, tracks incidents, sends alerts, and provides a public Turkey internet infrastructure dashboard. Includes AI-powered blog generation. pnpm monorepo with 3 packages.

**Live URL**: livedetector.softween.com

## Commands

```bash
# Development (from root)
pnpm install                     # Install all workspace deps
pnpm dev:worker                  # Hono API (:8787)
pnpm dev:web                     # Vite frontend (proxies /api → :8787)
pnpm build:web                   # Build React app
pnpm --filter worker run deploy  # Deploy the Worker by hand (a push to main does it, see CI/CD)
pnpm typecheck                   # Typecheck all packages

# Database
pnpm db:migrate:local            # Apply D1 migrations locally
pnpm db:migrate:remote           # Apply to production D1
```

Three scripts in the root `package.json` do not work: `build:shared` (`shared` is imported as TypeScript source and has no build), `deploy:web` (`web` has no deploy script) and `deploy:worker` (without `run`, pnpm starts its own `deploy` command).

## Tech Stack

### Worker (`apps/worker`)
- **Runtime**: Cloudflare Workers (`nodejs_compat`)
- **Framework**: Hono v4
- **Database**: D1 (SQLite) — `live-checker-db`
- **KV**: Round-robin offsets, cache
- **AI**: Cloudflare Workers AI (blog generation)
- **Email**: Cloudflare Email Service (binding `EMAIL`, sender `MAIL_FROM`). A mail it does not take raises the Sentry alert `[alert] Mail not sent`
- **Notifications**: Email + Telegram + Webhooks

### Web (`apps/web`)
- **Build**: Vite 7 + React 19 + TypeScript
- **Routing**: React Router 7
- **Styling**: Tailwind CSS 3, own components in `src/components/ui`
- **State**: React context for auth and theme
- **Charts**: Recharts
- **i18n**: react-i18next (TR/EN)
- **Analytics**: Mixpanel

### Shared (`packages/shared`)
- Types, constants, Zod validation schemas
- Imported as workspace dependency

## Architecture

```
apps/
├── worker/src/
│   ├── index.ts              # Hono app setup
│   ├── cron/scheduled.ts     # 5-min cron handler (monitoring engine)
│   ├── routes/               # 17 modules: auth, monitors, checks, visitor,
│   │                         #   status-page, heartbeat, apikeys, teams, incidents,
│   │                         #   sla, webhooks, turkey, blog, groups, tags, bulk,
│   │                         #   sitemap
│   ├── services/             # 20 services: ping, notification, heartbeat, ssl,
│   │                         #   turkey-ping, turkey-seed, turkey, trends, blog,
│   │                         #   ai-blog, sla, cleanup, bulk-import, auth, monitor,
│   │                         #   check, group, tag, apikey, team
│   ├── middleware/            # CORS, auth (JWT), rate-limit
│   └── lib/                  # Utilities
├── worker/migrations/        # 7 SQL migration files (apps/worker/migrations/)
├── web/src/
│   ├── App.tsx               # Router setup (20 lazy-loaded pages)
│   ├── pages/                # Dashboard, MonitorDetail, AddMonitor, Settings,
│   │                         #   StatusPage, Heartbeats, ApiKeys, Teams,
│   │                         #   TurkeyDashboard, Blog, ManageGroups, BulkImport
│   ├── components/           # UI, layout
│   ├── context/              # Auth, Theme
│   ├── hooks/                # useAuth, etc.
│   ├── api/                  # API client
│   └── i18n/                 # TR/EN translations
packages/
└── shared/src/
    ├── types.ts              # User, Monitor, Check, Incident, TurkeySite, BlogPost...
    ├── constants.ts          # Limits, intervals, retention periods
    └── validation.ts         # Zod schemas
```

### Scheduled Tasks (Cron — every 5 min)

| Task | Schedule |
| --- | --- |
| Checks of the monitors whose interval (5 or 10 min) is over, the longest unchecked first, 25 a run | Every 5 min |
| Status change detection → incidents | Every 5 min |
| Check results → DB | Every 5 min |
| Notifications (email/Telegram/webhook) | Every 5 min |
| Heartbeat expiry validation | Every 5 min |
| Turkey site monitoring (15/batch) | Every 5 min |
| Data cleanup (checks >30d, notifications >90d) | Daily |
| SSL certificate expiry checks | Daily |
| Template blog generation | Saturday 03:00 UTC |
| AI blog generation | Sunday 04:00 UTC |

### Monitor Types

HTTP (all methods), TCP, DNS, PING — with custom headers, keyword validation, configurable timeouts, expected status codes, maintenance windows.

### Notification Channels

Email (Cloudflare Email Service), Telegram, Webhooks — with 15-min cooldown, slow response detection, weekly reports.

## Cloudflare Bindings

| Binding | Type | Purpose |
| --- | --- | --- |
| `DB` | D1 | live-checker-db |
| `KV` | KV | Round-robin offsets, cache |
| `AI` | AI | Blog generation (Cloudflare Workers AI) |
| `EMAIL` | Email Service | Every mail, only from `livedetector@gtm.softween.com` |

## CI/CD

| Workflow | Trigger | Action |
| --- | --- | --- |
| `deploy-web.yml` | Push to main (apps/web/ or packages/shared/) | Build → deploy to Cloudflare Pages (`softween-live-checker`) |
| `deploy-worker.yml` | Push to main (apps/worker/ or packages/shared/) | Typecheck → unit tests → deploy to Cloudflare Workers |

## Key Limits

| Limit | Value |
| --- | --- |
| Max monitors/user | 25 |
| Max heartbeats/user | 5 |
| Check interval | 300s (5 min) |
| Cron batch size | 25 monitors |
| Turkey batch size | 15 sites |
| Data retention (checks) | 30 days |
| Notification log | 90 days |
| JWT expiry | 7 days |
| Mails per UTC day, by kind and recipient | `MAIL_LIMITS` in `apps/worker/src/lib/limits.ts`, 900 in all (the 5,000 a day of Cloudflare Email Service are shared with glossgo and getfund) |
| Password reset mails per account | 2 an hour |
| Requests per network on routes that send mail | 5 per 5 min, 20 a day (`mailRouteLimits`) |

## Gotchas

- **pnpm required** — `pnpm-workspace.yaml` defines workspace
- Internal name is "live-checker", marketing name is "livedetector"
- Node >=20, pnpm v9
- Worker unit tests: Node's built-in test runner with its TypeScript stripping, no extra deps (`pnpm --filter worker test`, `apps/worker/test/`, Node >=22.18); `deploy-worker.yml` runs them before deploy
- No staging environment — main branch is production
- D1 migrations must be applied manually (local and remote separately). Remote: production's `d1_migrations` stops at 0004 although 0005-0007 are in, so `db:migrate:remote` would run those again; run the statements of a new file by themselves
- Worker uses `wrangler.jsonc` (JSON with comments)
- A Worker keeps six requests waiting at a time: `cron/scheduled.ts` never asks more at once, a seventh would time out in the queue and read as an outage
- Silence makes a site down only after a second look and only while two control addresses answer (`isOnline` in `ping.service.ts`); otherwise it is our own line
- Türkiye sites go round robin through an offset in KV. Most refuse a checker in a data centre (4xx, 503, 52x): those answers are `unknown`, never `down`

## graphify

`graphify-out/GRAPH_REPORT.md` is a short map of this repo's code (main nodes, communities) and a starting point for
architecture questions. Its first line carries the date and nothing refreshes it by itself: newer code is not in it.
