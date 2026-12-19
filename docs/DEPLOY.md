# Deploying The Founder

This is a checklist, not a script: nothing in this repo deploys by itself.
The old `deploy.ps1` (which read `.env` and pushed every line as a plain env
var) is gone on purpose: secrets now live in Secret Manager.

Safety defaults until cut-over:

- the Cloud Scheduler job is created **paused**;
- `MT5_AUTO_EXECUTION_ENABLED=false` (and `MT5_ACC2_AUTO_EXECUTION_ENABLED=false`);
- `AUTO_REGISTER_TELEGRAM_WEBHOOK=false`, so the new service never re-points the
  live bot, neither at boot nor in the self-heal inside `/cron/tick`.

Firestore: The Founder's data (`founder_*` collections and
`telegram_admin_whitelist`) currently lives in GCP project
**`terunaconnectbot-503815`**. At first the new service reads and writes it
there, cross-project. Moving the data is a later, separate step.

---

## 1. Environment variables

Names only. Values come from the old service's configuration and from
Secret Manager; never commit them. "New" marks a name this repo introduces.
No variable was renamed.

### Secrets (Secret Manager, mounted with `--set-secrets`)

| Name | What it is |
| --- | --- |
| `TELEGRAM_SIGNAL_BOT_TOKEN` | Bot token of the signal bot (TheFounderAI) |
| `TELEGRAM_WEBHOOK_SECRET` | `secret_token` Telegram sends in `X-Telegram-Bot-Api-Secret-Token` |
| `GOLD_REPORT_BOT_TOKEN` | Optional second bot token for signal broadcasts (falls back to the signal bot) |
| `CRON_AUTH_TOKEN` | Token Cloud Scheduler sends in `x-cron-token` |
| `FOUNDER_ADMIN_TOKEN` | Operator token (`x-founder-admin-token`), also accepted by `/cron/*` |
| `MT5_BRIDGE_TOKEN` | Token for the MT5 bridge on the VPS (`X-Bridge-Token`), also accepted by `/cron/*` |
| `MT5_PASSWORD` / `ROBOFOREX_PASSWORD` | Password of the main MT5 account (investor password is enough) |
| `MT5_ACC2_BRIDGE_TOKEN` | Token for the second-account bridge |
| `MT5_ACC2_MANUAL_HMAC_SECRET` | HMAC secret that signs manual orders on the second account |
| `LOGIN_SESSION_SECRET` | Signs operator and portal session cookies |
| `LOGIN_USERS` | Operator logins, `email:password` pairs separated by `,` or `;` |
| `GOOGLE_OAUTH_CLIENT_SECRET` | Optional Google sign-in for operators |
| `DEEPSEEK_API_KEY` (alias `DEEPSEEK_AUTH_KEY`) | DeepSeek, the default AI provider |
| `GEMINI_API_KEY` | Only when `AI_PROVIDER` is the Gemini API instead of DeepSeek/Vertex |
| `FOUNDER_PAYMENT_BANK_HOLDER` | **New.** Account holder printed on profit-sharing invoices |
| `FOUNDER_PAYMENT_BANK_ACCOUNT` | **New.** Bank account number printed on invoices |
| `FOUNDER_PAYMENT_USDT_TRC20` | **New.** USDT (TRC20) wallet printed on invoices |

The three payment values are not credentials, but they identify a person and an
account, so they stay out of plain config. A missing value prints
"belum dikonfigurasi (not configured)" on the invoice instead of failing.

### Plain configuration (`--set-env-vars` / `--env-vars-file`)

Service and web

| Name | Notes |
| --- | --- |
| `PUBLIC_URL` | Default `https://founder.syordsitanala.com` (**default changed**, was `https://ai.syordsitanala.com`). Used for the Telegram webhook URL and web-app buttons |
| `FOUNDER_DOMAINS` | Default `founder.syordsitanala.com` (**default changed**, was empty). The site answers at `/` on every host anyway |
| `LOGIN_GATE_HOSTS` | Default empty (**default changed**, was `ai.syordsitanala.com`): the public site is not locked |
| `LOGIN_GATE_ENABLED`, `LOGIN_GATE_STRICT`, `LOGIN_GATE_PUBLIC_PATHS` | Login gate switches |
| `LOGIN_ALLOWED_EMAILS`, `GOOGLE_OAUTH_CLIENT_ID` | Google sign-in for operators |
| `LOGIN_SESSION_HOURS`, `LOGIN_REMEMBER_HOURS`, `PORTAL_SESSION_HOURS` | Session lengths |
| `MARKET_DATA_RATE_LIMIT`, `CHART_RATE_LIMIT`, `CHART_STALE_MAX_MS` | Public market-data limits |
| `NODE_ENV` (`production`), `LOG_LEVEL` | |
| `PORT`, `K_SERVICE` | Set by Cloud Run. Never set `K_SERVICE` yourself |
| `PUPPETEER_EXECUTABLE_PATH` | Set by the Dockerfile (Chromium for the desk report cards) |

Runtime switches

| Name | Before cut-over | Notes |
| --- | --- | --- |
| `AUTO_REGISTER_TELEGRAM_WEBHOOK` | `false` | `false` (any case) disables boot registration and the `/cron/tick` self-heal |
| `MT5_AUTO_EXECUTION_ENABLED` | `false` | Main-account auto execution |
| `MT5_AUTO_EXECUTION_DRY_RUN` | as before | |
| `MT5_ACC2_AUTO_EXECUTION_ENABLED` | `false` | Second-account auto execution |
| `ENABLE_BACKGROUND_LOOPS` | `false` | `true` = legacy in-process timers and polling (needs min-instances 1) |
| `DISABLE_TELEGRAM_POLLING` | `true` | Only matters with background loops |
| `ENABLE_PHASE4_SHADOW_MODE`, `ENABLE_PHASE5_LIVE_CANARY` | as before | Governance flags |

Google Cloud and AI

| Name | Notes |
| --- | --- |
| `GOOGLE_CLOUD_PROJECT` | Firestore project. Set `terunaconnectbot-503815` at first. It is also the default Vertex project and appears in monitoring log links |
| `VERTEX_PROJECT_ID`, `VERTEX_LOCATION` | Vertex AI (Gemini, Claude, embeddings, image, TTS token) |
| `AI_PROVIDER` | Default `deepseek` |
| `DEEPSEEK_MODEL`, `DEEPSEEK_BASE_URL`, `DEEPSEEK_NAME` (alias `DEEPSEEK_KEY_NAME`) | |
| `USING_CLAUDE`, `CLAUDE_MODEL_ID`, `CLAUDE_OPUS_MODEL_ID`, `CLAUDE_LOCATION` | Claude on Vertex AI |
| `FOUNDER_PAYMENT_BANK_NAME` | **New.** Bank name printed on invoices (e.g. the old hard-coded bank) |

Telegram

| Name | Notes |
| --- | --- |
| `TELEGRAM_SIGNAL_BOT_USERNAME` | Username of the signal bot, without `@`. Used in messages and links; never hard-coded |
| `TELEGRAM_CHAT_ID`, `TELEGRAM_ADMIN_CHAT_ID`, `FOUNDER_ADMIN_CHAT_ID` | Owner/admin chats |
| `NOTIFICATION_DEFAULT_CHANNEL` | Only `telegram` remains |

MT5 accounts and bridge (VPS)

| Name | Notes |
| --- | --- |
| `VM_BRIDGE_URL` | HTTPS URL of the main bridge on the VPS |
| `MT5_BRIDGE_TIMEOUT_MS`, `MT5_CANDLES_TIMEOUT_MS`, `MT5_BROKER_TZ_OFFSET_HOURS` | |
| `IS_ROBOFOREX` | `true` switches the account set below from `MT5_*` to `ROBOFOREX_*` |
| `MT5_LOGIN`, `MT5_SERVER`, `MT5_BROKER`, `MT5_ACCOUNT_NAME`, `MT5_ACCOUNT_TYPE` | Main account |
| `ROBOFOREX_LOGIN`, `ROBOFOREX_SERVER`, `ROBOFOREX_BROKER`, `ROBOFOREX_ACCOUNT_NAME`, `ROBOFOREX_ACCOUNT_TYPE` | Alternative main account |
| `MT5_ACC2_LOGIN`, `MT5_ACC2_BRIDGE_URL`, `MT5_ACC2_NOTIFY_CHAT_ID`, `MT5_ACC2_MANUAL_CHAT_ID`, `MT5_ACC2_MANUAL_ALLOWED_USER_IDS`, `MT5_ACC2_MANUAL_ANYWHERE_USER_IDS`, `MT5_ACC2_MANUAL_TRADING_ENABLED`, `MT5_ACC2_MANUAL_DRY_RUN`, `MT5_ACC2_MANUAL_RISK_PCT`, `MT5_ACC2_MANUAL_MAX_RISK_PCT`, `MT5_ACC2_AUTO_EXECUTION_DRY_RUN`, `MT5_ACC2_AUTO_EXECUTION_SYMBOLS` | Second account |
| `MT5_ORDER_NOTIFY_ENABLED`, `MT5_ORDER_NOTIFY_CHAT_ID`, `MT5_ORDER_NOTIFY_LOGIN`, `MT5_TP_MONITOR_24H` | Order notifications |

Signals, reports and recaps

| Name | Notes |
| --- | --- |
| `GOLD_SYMBOL`, `GOLD_MA_TYPE`, `GOLD_ANALYSIS_CACHE_MS`, `DXY_SYMBOL` | |
| `GOLD_REPORT_ENABLED`, `GOLD_REPORT_CHAT_ID`, `GOLD_REPORT_START_HOUR`, `GOLD_REPORT_END_HOUR`, `GOLD_REPORT_FULL_HOURS`, `GOLD_SIGNAL_MIN_SCORE`, `GOLD_SIGNAL_TIMEFRAME` | Lists use `;` |
| `FOREX_REPORT_ENABLED`, `FOREX_REPORT_CHAT_ID`, `FOREX_REPORT_END_HOUR`, `FOREX_SIGNAL_SYMBOLS`, `FOREX_SIGNAL_TIMEFRAME` | |
| `NASDAQ_REPORT_ENABLED`, `NASDAQ_SIGNAL_TIMEFRAME`, `NASDAQ_SYMBOL` | |
| `DESK_PERF_REPORT_ENABLED`, `DESK_PERF_LOGIN`, `DESK_PERF_BASE_CAPITAL_USD`, `DESK_PERF_CHALLENGE_TARGET_PCT`, `DESK_PERF_GOLD_CHAT_ID`, `DESK_PERF_FOREX_CHAT_ID`, `DESK_PERF_INCLUDE_ADMIN` | |
| `FOUNDER_RECAP_ENABLED`, `FOUNDER_RECAP_DAILY_HOUR`, `FOUNDER_RECAP_DAILY_MINUTE`, `FOUNDER_RECAP_WEEKLY_HOUR`, `FOUNDER_RECAP_WEEKLY_MINUTE` | |
| `MACRO_RECAP_ENABLED`, `MACRO_RECAP_CHAT_IDS`, `MACRO_RECAP_EVENT_TYPES`, `MACRO_RECAP_BROKER_UTC_OFFSET_HOURS` | |
| `PHASE4_REGISTRY_MODE`, `PHASE4_REGISTRY_PATH`, `PHASE4_SHADOW_LEDGER_PATH`, `PHASE5_CANARY_AUDIT_LOG_PATH`, `PHASE5_CANARY_STATE_PATH` | Strategy registry and canary state |

### No longer read by this service

Leave these on the TerunaConnect service only: `FONNTE_TOKEN`, `WHATSAPP_PROVIDER`,
`META_PHONE_NUMBER_ID`, `META_ACCESS_TOKEN`, `META_VERIFY_TOKEN`, `META_WABA_ID`,
`ADMIN_NUMBERS`, `SPREADSHEET_ID`, `TELEGRAM_TIMMY_AI_BOT_TOKEN`, `TAIGA_*`,
`SPOTIFY_*`, `GOOGLE_MAPS_API_KEY`, `FIREBASE_STORAGE_BUCKET`, `METAAPI_*`.
`FONNTE_TOKEN` no longer unlocks `/cron/*`.

---

## 2. Cloud Run (first deploy, before cut-over)

- [ ] Pick the project for the service (a new project, or `terunaconnectbot-503815`) and enable: Cloud Run, Cloud Build, Artifact Registry, Secret Manager, Cloud Scheduler, Vertex AI, Cloud Text-to-Speech.
- [ ] Create a runtime service account for the service (for example `the-founder-run`).
- [ ] Grant it `roles/datastore.user` on **`terunaconnectbot-503815`** (cross-project Firestore), `roles/secretmanager.secretAccessor` on the secrets, and `roles/aiplatform.user` on the Vertex project.
- [ ] Create one Secret Manager secret per name in the Secrets table (copy the values from the old service; rotate the ones listed in the README).
- [ ] Write the plain config to an env-vars file kept outside the repo, with `AUTO_REGISTER_TELEGRAM_WEBHOOK=false`, `MT5_AUTO_EXECUTION_ENABLED=false`, `MT5_ACC2_AUTO_EXECUTION_ENABLED=false`, `ENABLE_BACKGROUND_LOOPS=false`, `GOOGLE_CLOUD_PROJECT=terunaconnectbot-503815`, `PUBLIC_URL=https://founder.syordsitanala.com`.
- [ ] Deploy from a clean checkout of this repo (the `.gitattributes` keeps strategy files LF, which the registry's SHA-256 pins need):

  ```sh
  gcloud run deploy the-founder \
    --project <PROJECT> --region asia-southeast1 --source . \
    --service-account the-founder-run@<PROJECT>.iam.gserviceaccount.com \
    --allow-unauthenticated --cpu-throttling --min-instances 0 --max-instances 1 \
    --memory 1Gi --timeout 300 \
    --env-vars-file <path-outside-repo>/founder.env.yaml \
    --set-secrets TELEGRAM_SIGNAL_BOT_TOKEN=TELEGRAM_SIGNAL_BOT_TOKEN:latest,CRON_AUTH_TOKEN=CRON_AUTH_TOKEN:latest,...
  ```

  The old service used the same scale-to-zero flags. It also had
  `--network default --subnet default --vpc-egress private-ranges-only`; the
  bridge is reached over public HTTPS, so no VPC is needed for it.
- [ ] If the project enforces `iam.allowedPolicyMemberDomains`, `--allow-unauthenticated` fails. The old repo carried a `policy.yaml` that allowed all values for that constraint at project level (`gcloud resource-manager org-policies set-policy policy.yaml --project <PROJECT>`); recreate it only if needed.
- [ ] Smoke test the `*.run.app` URL: `GET /health` (and `/healthz`), `GET /`, `GET /founder`, `GET /robots`, `GET /performance`; `GET /api/founder/mt5/accounts` without auth gives `401`. Cloud Run reserves some paths ending in `z` on the public URL, so external uptime checks should use `/health`; container probes can use `/healthz`.
- [ ] Map the domain: verify `syordsitanala.com` for the project if needed, then `gcloud beta run domain-mappings create --service the-founder --domain founder.syordsitanala.com --region asia-southeast1` and add the DNS record it prints. Check `https://founder.syordsitanala.com/` serves the home page.

## 3. Cloud Scheduler (created paused)

- [ ] Create the job with a schedule that cannot fire soon, then pause it at once:

  ```sh
  gcloud scheduler jobs create http founder-cron-tick \
    --project <PROJECT> --location asia-southeast1 \
    --schedule "0 0 1 1 *" --time-zone "Asia/Jakarta" \
    --uri "https://founder.syordsitanala.com/cron/tick" --http-method POST \
    --headers "x-cron-token=$(gcloud secrets versions access latest --secret CRON_AUTH_TOKEN --project <PROJECT>)" \
    --attempt-deadline 300s
  gcloud scheduler jobs pause founder-cron-tick --project <PROJECT> --location asia-southeast1
  ```

- [ ] Optional manual triggers stay available with the same token: `POST /cron/founder-daily-report`, `POST /cron/founder-morning-briefing`, `POST /cron/shadow-daily-digest`. They are once-per-day guarded in Firestore, shared with the old service, so they do not double-send.

## 4. Telegram (TheFounderAI)

Before cut-over the live bot keeps its webhook on the old service
(`https://ai.syordsitanala.com/webhook/telegram/signal`). Do not call
`POST /webhook/telegram/register` on the new service yet.

- [ ] In BotFather, rename the signal bot's display name to **TheFounderAI** (`/setname`) and update `/setdescription` and `/setabouttext`. A bot's username cannot be changed there; if you want a new username, create a new bot and use its token and username.
- [ ] Set `TELEGRAM_SIGNAL_BOT_USERNAME` to the bot's username (without `@`).
- [ ] Sync the command menu once: `node --env-file=.env scripts/sync_telegram_commands.mjs --dry-run`, then without `--dry-run`.

## 5. Cut-over checklist

- [ ] On the **old** TerunaConnect service: stop all Founder work in one step: set `AUTO_REGISTER_TELEGRAM_WEBHOOK=false` there (otherwise its `/cron/tick` self-heal re-points the signal bot back to `ai.syordsitanala.com` within 15 minutes) and remove the Founder parts from its scheduled tick, or pause its `terunaconnect-cron-tick` job if nothing else needs it.
- [ ] On the new service: set `AUTO_REGISTER_TELEGRAM_WEBHOOK=true` (or remove it) and restore `MT5_AUTO_EXECUTION_ENABLED` / `MT5_ACC2_AUTO_EXECUTION_ENABLED` to their production values; deploy.
- [ ] Register the webhook: `POST https://founder.syordsitanala.com/webhook/telegram/register` with header `x-cron-token`, then check `GET /webhook/telegram/status` shows `https://founder.syordsitanala.com/webhook/telegram/signal` and no recent error.
- [ ] Resume the scheduler: `gcloud scheduler jobs update http founder-cron-tick --schedule "*/15 * * * *" ...` then `gcloud scheduler jobs resume founder-cron-tick ...`.
- [ ] Watch one tick in the logs (`POST /cron/tick` returns 200) and send `/start` and `/help` to the bot.
- [ ] Old links: `ai.syordsitanala.com/founder/*` belongs to the old service; redirect it to `https://founder.syordsitanala.com/founder/*` there if needed. `/founder/*` keeps working on the new domain.

## 6. Later

- [ ] Move Firestore (`founder_*`, `telegram_admin_whitelist`) into the new project, then change `GOOGLE_CLOUD_PROJECT` and drop the cross-project grant.
