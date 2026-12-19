# The Founder

The Founder is a forex and MetaTrader 5 algorithmic-trading product:

- a public site with an AI chat, the robot (Expert Advisor) catalogue, performance and research pages;
- signal evaluation for XAUUSD, NAS100 and a set of forex pairs, broadcast to Telegram groups only when every gate passes;
- a risk sentinel for the live MT5 accounts (margin and drawdown alerts, a high-water-mark kill-switch, the daily report, the morning briefing);
- auto execution and manual orders on MT5 through a bridge running on a Windows VPS;
- an operator terminal, an investor portal with profit-sharing invoices;
- **TheFounderAI**, the Telegram signal bot (formerly Timmy Signals);
- strategy research tooling: a strategy contract, a validation gate, an evolution/shadow pipeline and a Phase 5 live canary.

## Architecture

```
            Telegram (TheFounderAI)          browsers / investors
                    │ webhook                        │
                    ▼                                ▼
   ┌─────────────────────────────────────────────────────────────┐
   │ Cloud Run service (Node 20, Express, scale to zero)         │
   │  /                    site (also /founder/* for old links)  │
   │  /api/founder, /api/tenants/founder, /api/chat/founder      │
   │  /api/gold            market analysis (rate limited)        │
   │  /webhook/telegram/signal                                   │
   │  /cron/tick …         driven by Cloud Scheduler             │
   └──────────┬───────────────────────┬───────────────┬──────────┘
              │                       │               │
     Cloud Scheduler            Firestore        MT5 bridge (VPS)
     POST /cron/tick           founder_*,        Python/FastAPI behind
     every 15 min              telegram_admin_   Caddy TLS; main account
     (x-cron-token)            whitelist         and /acc2 second account
                                                  (X-Bridge-Token)
```

- **Cloud Run** runs `src/index.js` with `--min-instances 0 --max-instances 1 --cpu-throttling`. No timers run in the request-less container (`ENABLE_BACKGROUND_LOOPS=false`); `ENABLE_BACKGROUND_LOOPS=true` brings back the legacy in-process loops for a min-instances-1 setup.
- **Cloud Scheduler** calls `POST /cron/tick` every 15 minutes. One tick evaluates the signals, the recaps, the risk sentinel (including the 23:45+ daily report and the 07:00 briefing), the second account, the post-release macro recap, and self-heals the bot webhook. Daily jobs are once-per-day guarded in Firestore.
- **MT5 bridge on a VPS**: `scripts/mt5_*.py` (FastAPI bridge, trade executor, manual orders, account probes) and the `.ps1` / `.bat` scripts that install and start it. The service reaches it at `VM_BRIDGE_URL` (and `MT5_ACC2_BRIDGE_URL`) over HTTPS with a token. See `docs/PROGRESS_MT5_VPS.md`.
- **Firestore** is the primary store: `founder_*` collections and `telegram_admin_whitelist`. The `data/*.json` mirrors of accounts, invoices, admins and the billboard are written at runtime, gitignored, and optional; `data/*.example.json` shows their shape. It currently lives in GCP project `terunaconnectbot-503815` and is read cross-project at first.
- **TheFounderAI** (`src/services/telegramBotDispatcher.js`) answers on `POST /webhook/telegram/signal`. Its username comes from `TELEGRAM_SIGNAL_BOT_USERNAME`.
- **AI**: DeepSeek by default (`AI_PROVIDER`); Gemini, Claude, embeddings and images on Vertex AI; Cloud Text-to-Speech for the morning briefing.

Layout: `src/` (routes, controllers, services, `core/` risk kernel, `indicators/`, `strategies/`, `validation/`, `evolution/`, `canary/`), `public/tenants/founder/` (site), `public/login/` (operator sign-in), `scripts/` (VPS bridge, research and phase runners, operator CLIs), `tests/`, `docs/`.

## Local development

Requirements: Node 20+. One test (`test_secondary_account_manual_orders.mjs`) also needs Python 3 on `PATH` (or `PYTHON=`) and a git checkout, because it checks that the locked risk and bridge files are unmodified.

```sh
npm install
npm test            # hermetic: outbound network blocked, no .env read
```

To run the server, put the variables you need in a local `.env` (never commit it). Keep the safety switches off so a local run cannot touch the live bot or accounts:

```sh
PORT=8081
AUTO_REGISTER_TELEGRAM_WEBHOOK=false
ENABLE_BACKGROUND_LOOPS=false
DISABLE_TELEGRAM_POLLING=true
MT5_AUTO_EXECUTION_ENABLED=false
MT5_ACC2_AUTO_EXECUTION_ENABLED=false
```

Then `npm start` and open `http://localhost:8081/`. Do not use port 8080 locally: with `AUTO_REGISTER_TELEGRAM_WEBHOOK` unset, a server on 8080 registers the bot webhook at boot.

Health check: `GET /healthz` (alias `/health`).

Tests: `npm test` runs `tests/run-hermetic.mjs`, which lists the tests it runs and the ones it leaves out (they need the live bridge, the production `.env`, Firestore or a gitignored dataset). Single scripts: `npm run test:founder-routes`, `test:login-gate`, `test:security`, `test:rate-limit`, `test:portal-credentials`, `test:telegram-format`, `test:gold-signal`, `test:gold-targets`, `test:news-guard`, `test:signal-recap`, `test:market-qa`, `test:daily-once`.

## Environment variables

Names only; `docs/DEPLOY.md` splits them into secrets and plain config.

- Service and web: `PORT`, `NODE_ENV`, `LOG_LEVEL`, `PUBLIC_URL`, `FOUNDER_DOMAINS`, `MARKET_DATA_RATE_LIMIT`, `CHART_RATE_LIMIT`, `CHART_STALE_MAX_MS`, `PUPPETEER_EXECUTABLE_PATH`
- Switches: `ENABLE_BACKGROUND_LOOPS`, `AUTO_REGISTER_TELEGRAM_WEBHOOK`, `DISABLE_TELEGRAM_POLLING`, `ENABLE_PHASE4_SHADOW_MODE`, `ENABLE_PHASE5_LIVE_CANARY`
- Auth: `CRON_AUTH_TOKEN`, `FOUNDER_ADMIN_TOKEN`, `LOGIN_SESSION_SECRET`, `LOGIN_USERS`, `LOGIN_GATE_ENABLED`, `LOGIN_GATE_HOSTS`, `LOGIN_GATE_STRICT`, `LOGIN_GATE_PUBLIC_PATHS`, `LOGIN_ALLOWED_EMAILS`, `LOGIN_SESSION_HOURS`, `LOGIN_REMEMBER_HOURS`, `PORTAL_SESSION_HOURS`, `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`
- Google Cloud and AI: `GOOGLE_CLOUD_PROJECT`, `VERTEX_PROJECT_ID`, `VERTEX_LOCATION`, `AI_PROVIDER`, `DEEPSEEK_API_KEY` (`DEEPSEEK_AUTH_KEY`), `DEEPSEEK_MODEL`, `DEEPSEEK_BASE_URL`, `DEEPSEEK_NAME` (`DEEPSEEK_KEY_NAME`), `GEMINI_API_KEY`, `USING_CLAUDE`, `CLAUDE_MODEL_ID`, `CLAUDE_OPUS_MODEL_ID`, `CLAUDE_LOCATION`
- Telegram: `TELEGRAM_SIGNAL_BOT_TOKEN`, `TELEGRAM_SIGNAL_BOT_USERNAME`, `TELEGRAM_WEBHOOK_SECRET`, `TELEGRAM_CHAT_ID`, `TELEGRAM_ADMIN_CHAT_ID`, `FOUNDER_ADMIN_CHAT_ID`, `NOTIFICATION_DEFAULT_CHANNEL`, `GOLD_REPORT_BOT_TOKEN`
- MT5 and bridge: `VM_BRIDGE_URL`, `MT5_BRIDGE_TOKEN`, `MT5_BRIDGE_TIMEOUT_MS`, `MT5_CANDLES_TIMEOUT_MS`, `MT5_BROKER_TZ_OFFSET_HOURS`, `IS_ROBOFOREX`, `MT5_LOGIN`, `MT5_PASSWORD`, `MT5_SERVER`, `MT5_BROKER`, `MT5_ACCOUNT_NAME`, `MT5_ACCOUNT_TYPE`, `ROBOFOREX_LOGIN`, `ROBOFOREX_PASSWORD`, `ROBOFOREX_SERVER`, `ROBOFOREX_BROKER`, `ROBOFOREX_ACCOUNT_NAME`, `ROBOFOREX_ACCOUNT_TYPE`, `MT5_AUTO_EXECUTION_ENABLED`, `MT5_AUTO_EXECUTION_DRY_RUN`, `MT5_ORDER_NOTIFY_ENABLED`, `MT5_ORDER_NOTIFY_CHAT_ID`, `MT5_ORDER_NOTIFY_LOGIN`, `MT5_TP_MONITOR_24H`
- Second account: `MT5_ACC2_LOGIN`, `MT5_ACC2_BRIDGE_URL`, `MT5_ACC2_BRIDGE_TOKEN`, `MT5_ACC2_MANUAL_HMAC_SECRET`, `MT5_ACC2_NOTIFY_CHAT_ID`, `MT5_ACC2_MANUAL_CHAT_ID`, `MT5_ACC2_MANUAL_ALLOWED_USER_IDS`, `MT5_ACC2_MANUAL_ANYWHERE_USER_IDS`, `MT5_ACC2_MANUAL_TRADING_ENABLED`, `MT5_ACC2_MANUAL_DRY_RUN`, `MT5_ACC2_MANUAL_RISK_PCT`, `MT5_ACC2_MANUAL_MAX_RISK_PCT`, `MT5_ACC2_AUTO_EXECUTION_ENABLED`, `MT5_ACC2_AUTO_EXECUTION_DRY_RUN`, `MT5_ACC2_AUTO_EXECUTION_SYMBOLS`
- Signals and reports: `GOLD_SYMBOL`, `GOLD_MA_TYPE`, `GOLD_ANALYSIS_CACHE_MS`, `DXY_SYMBOL`, `GOLD_REPORT_ENABLED`, `GOLD_REPORT_CHAT_ID`, `GOLD_REPORT_START_HOUR`, `GOLD_REPORT_END_HOUR`, `GOLD_REPORT_FULL_HOURS`, `GOLD_SIGNAL_MIN_SCORE`, `GOLD_SIGNAL_TIMEFRAME`, `FOREX_REPORT_ENABLED`, `FOREX_REPORT_CHAT_ID`, `FOREX_REPORT_END_HOUR`, `FOREX_SIGNAL_SYMBOLS`, `FOREX_SIGNAL_TIMEFRAME`, `NASDAQ_REPORT_ENABLED`, `NASDAQ_SIGNAL_TIMEFRAME`, `NASDAQ_SYMBOL`, `DESK_PERF_REPORT_ENABLED`, `DESK_PERF_LOGIN`, `DESK_PERF_BASE_CAPITAL_USD`, `DESK_PERF_CHALLENGE_TARGET_PCT`, `DESK_PERF_GOLD_CHAT_ID`, `DESK_PERF_FOREX_CHAT_ID`, `DESK_PERF_INCLUDE_ADMIN`, `FOUNDER_RECAP_ENABLED`, `FOUNDER_RECAP_DAILY_HOUR`, `FOUNDER_RECAP_DAILY_MINUTE`, `FOUNDER_RECAP_WEEKLY_HOUR`, `FOUNDER_RECAP_WEEKLY_MINUTE`, `MACRO_RECAP_ENABLED`, `MACRO_RECAP_CHAT_IDS`, `MACRO_RECAP_EVENT_TYPES`, `MACRO_RECAP_BROKER_UTC_OFFSET_HOURS`
- Strategy registry and canary: `PHASE4_REGISTRY_MODE`, `PHASE4_REGISTRY_PATH`, `PHASE4_SHADOW_LEDGER_PATH`, `PHASE5_CANARY_AUDIT_LOG_PATH`, `PHASE5_CANARY_STATE_PATH`
- Invoices (new): `FOUNDER_PAYMENT_BANK_NAME`, `FOUNDER_PAYMENT_BANK_HOLDER`, `FOUNDER_PAYMENT_BANK_ACCOUNT`, `FOUNDER_PAYMENT_USDT_TRC20`
- Set by Cloud Run only: `K_SERVICE`

Lists inside a value (chat IDs, symbols) use `;`, because `--set-env-vars` separates variables with commas.

## Deploying

Nothing here deploys by itself. Follow `docs/DEPLOY.md`: secrets in Secret Manager, the Scheduler job created paused, `MT5_AUTO_EXECUTION_ENABLED=false` and `AUTO_REGISTER_TELEGRAM_WEBHOOK=false` until cut-over.

## Provenance

Extracted on 2026-12-19 from syordsitanala/terunaconnectbot at 4ac8e51; history stays there; secrets that were in that history are being rotated.
