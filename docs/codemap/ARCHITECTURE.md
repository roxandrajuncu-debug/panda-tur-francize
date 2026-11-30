# Architecture — panda-tur-francize

**What it is:** CRM for Panda Tur Moldova franchise applications (lead funnel, business-card OCR, Telegram Mini App, AI images, invoices). Node.js ≥18 ES modules as Vercel serverless functions, static HTML/JS frontend, Supabase (Postgres + Storage). No framework, no build step, no tests.

## Top-level structure
- `api/` — one file = one Vercel function = one URL (`api/leads.js` → `/api/leads`). Timeouts for heavy ones in `vercel.json`.
- `lib/` — shared server logic imported by `api/`.
- `public/` — static pages served as-is (`cleanUrls`: `/aplica` → `aplica.html`; `/admin` → `index.html` via rewrite).
- `supabase/` — SQL schema and migrations, applied manually in the Supabase SQL Editor (not auto-run).

## Domains
| Domain | Logic | API | UI |
|---|---|---|---|
| Leads / funnel (stages, history, score) | `lib/lead.js` (validation, stages, sources), `lib/store.js` | `api/leads.js` (team), `api/apply.js` (public form) | `public/index.html` + `public/app.js` (score computed here), `public/aplica.html` |
| Business-card OCR | `lib/claude.js`, `lib/cfvision.js` | `api/ocr.js`, `api/doc.js` (original file) | CRM "Scanează vizită" |
| Telegram Mini App & bot | `lib/tgauth.js` (initData signature), `lib/telegram.js`, `lib/packages.js` | `api/tg-app.js`, `api/telegram.js` | `public/tg.html` |
| AI images | `lib/imagegen.js` (Cloudflare Workers AI) | `api/generate.js` | `public/imagini.html` |
| Invoices (PDF, auto on "Contract") | `lib/invoices.js` (pdf-lib, prices, Postgres sequence) | `api/invoices.js`, triggered from `api/leads.js` | CRM lead card |
| Voice agent leads | — | `api/voice-lead.js` (ElevenLabs webhook, `X-Voice-Secret`) | `/aplica` |
| MCP server for Claude | — | `api/mcp.js` (Bearer `MCP_TOKEN`) | — |
| Login | `lib/auth.js` | `api/login.js`, `api/config.js` | `public/login.html` |

## Entry points
HTTP only: every file in `api/` is a route; method dispatch inside `export default handler(req, res)` (`GET/POST/PUT/DELETE`, `?id=`). Webhooks: `api/voice-lead.js` (ElevenLabs), `api/mcp.js` (Claude Code MCP). No cron, no queues.

## Hub files
- `lib/http.js` — `send`, `readBody`; used by almost every endpoint.
- `lib/store.js` — all Supabase REST/Storage access (service role key from env).
- `lib/auth.js` — team password + signed session cookie (`isAuthed`).
- `lib/lead.js` — lead field enums and validation, stage → status mapping.
- `public/app.js` — the whole CRM frontend.

## Cross-cutting patterns
- **Auth:** CRM endpoints check `isAuthed(req)` (cookie); Mini App checks Telegram `initData`; webhooks check a secret header; `/api/apply` is public.
- **DB:** only through `lib/store.js`; RLS on with no policies, so only the server key works.
- **Config:** env vars in Vercel only (see README table); nothing secret in code.
- **i18n:** none, UI in Romanian. Times in Moldova time.

## Where to add
- **New endpoint:** create `api/<name>.js` with `export default async function handler(req, res)`, use `lib/http.js` and `lib/auth.js`; add `maxDuration` in `vercel.json` if slow.
- **New page:** `public/<name>.html` (reachable at `/<name>`).
- **New table/column:** new `supabase/migrare-<topic>.sql`, run it in the SQL Editor, then access via `lib/store.js`.
- **Tests:** none exist yet.
