# ZILLION

ZILLION is the ZCOS Capital galaxy. It uses the seven shared ZCOS domains:

- Identity
- Memory
- Knowledge
- Apps
- Desk
- Settings
- Portal

Inside ZILLION, the shared **Desk** domain resolves to the **CAPITAL Desk**. The persistent five-control Dock is **PROSPER**:

`Chat | Upload | Budget | Trade | Invest`

PROSPER is the Dock, not a planet. CAPITAL is the specialized Desk, not an eighth domain. Budget, Trade, and Invest are CAPITAL functions surfaced through PROSPER.

## Capital ownership

ZILLION owns budgeting, investing, market intelligence, paper trading, trading education, strategy validation, broker connections, and governed capital workflows.

ZAR is the authenticated operator and conversational front door. It launches ZILLION with a short-lived, owner-bound grant and delegates Finance requests through the typed Capital capability. ZILLION calls shared ZCOS model, web, knowledge, and approval authorities through signed, owner-bound requests.

The user does not have to understand provider adapters, evaluation stages, ingestion pipelines, or governance internals. When an action requires data, credentials, authorization, a connected account, or another prerequisite, ZAR asks for the missing input at the point it is needed.

## Trading experience

The normal user-facing Trade entry is intentionally simple:

`Trade -> Live | Simulation`

Tapping **Trade** in the PROSPER Dock exposes **LIVE** and **SIMULATION** inside the Dock interaction. Internal learning, strategy, sandbox, external-paper, evaluation, qualification, governance, validation, provider, and certification machinery remains implementation detail rather than primary user navigation.

Simulation uses isolated simulated capital. Live uses real connected-account data and real broker execution only.

### Live setup

Live is implemented as a complete prerequisite-driven flow rather than a dead blocked page:

1. ZAR checks Live readiness.
2. If no broker is connected, ZAR asks the user to connect Webull or Tradovate and supplies the required connection fields.
3. Connected Webull accounts are verified against the provider.
4. Account positions and recent order history are retrieved from Webull's account APIs when the required access token is available.
5. Market quotes use the configured market-data service.
6. ZAR asks for any remaining qualification, production-certification, or risk-control requirement before a real order can be transmitted.
7. Every Live order still requires an explicit user submit action and passes the server-side execution gates.

Live proposals issue a short-lived, single-use approval bound to the exact account, symbol, direction, entry, stop, target, size, risk amount, and order type. Submission rejects changed, expired, or replayed approvals. Webull and Tradovate live orders enforce per-trade risk, accumulated open risk, daily-loss capacity, and drawdown capacity.

Every external entry now also requires a durable `orderIntentId` (or `Idempotency-Key`). ZILLION atomically claims that intent before submission, binds it to the exact order/account/environment, and sends a stable client order ID to the provider. A concurrent or later retry returns the stored outcome without another broker call. Reusing the intent for changed instructions is rejected. Transport failures and ambiguous server responses become `unknown` and require reconciliation rather than blind resubmission. Accepted orders use a separately coordinated internal trade link to prevent duplicate journal/risk records.

`GET /api/trading/execution/order-intents` lists the owner's intents. `POST /api/trading/execution/reconcile` with `{ "provider": "webull" }` or `{ "provider": "tradovate" }` reads provider orders and updates exact client/broker-ID matches through submitted, partially filled, filled, cancelled, and rejected states. Missing IDs and unrecognized statuses require attention; ZILLION never fuzzy-matches a similar order to clear an ambiguous submission. Tradovate's client order ID is a reconciliation label, not broker-side deduplication.

Webull exits use the same durable-intent protection and remain pinned to the entry environment and account. A rejected or ambiguous exit leaves the trade open. An accepted exit also leaves the trade open until reconciliation confirms it filled; resuming the same filled close intent then completes the internal close. This step reconciles order state only. Cash, positions, fees, and fill-price accounting still require the later account-wide reconciliation work before production certification.

`ZILLION_LIVE_TRADING_CERTIFIED` is fail-closed (`false`) by default and is an explicit production operator setting. It is not a compile-time permanent blocker. Set it to `true` only after the deployment/security certification for real-money execution is complete. Numeric limits use ZILLION's recorded live activity; certification must also reconcile manual or otherwise external broker activity before relying on them as account-wide limits.

No autonomous scheduler that transmits live trades is started by the application.

### Sandbox certification

Webull stock orders now use Trading API v3, `combo_type: "NORMAL"`, exact client-order acknowledgments, and deterministic 32-character client order IDs. Sandbox certification is pinned to the official sandbox host and a broker-returned exact account. Tradovate demo certification is pinned to the demo host, numeric broker order IDs, the exact account, and `clOrdId`; cancellation acknowledgment is followed by separate terminal order detail.

Tradovate's separate credential store encrypts username, password, CID, and SEC values at rest and migrates legacy plaintext at startup. Tokens are isolated by owner, environment, and credential fingerprint and are invalidated when saved credentials change.

The `certify:sandbox` command supports real account-only preflight and an explicitly confirmed one-share/one-contract sandbox/demo order lifecycle. A certified run requires one durable submission, replay without resubmission, exact reconciliation, cancellation, and terminal `cancelled` detail. Reports are owner-only sanitized JSON under `.certification/` by default. See [SANDBOX_CERTIFICATION.md](./SANDBOX_CERTIFICATION.md).

The executable harness and broker-shaped mocked tests are implemented, but **no real Webull or Tradovate sandbox/demo certification has occurred yet**. Real certification remains credential-gated and does not certify live trading, cash/position/fee accounting, account-wide risk, or flat positions.

### Strategy validation

Backtests include net-of-cost results, a chronological 70/30 in-sample/out-of-sample split, three sequential evaluation windows, parameter-sensitivity diagnostics, buy-and-hold context, and stop-first accounting for bars that touch both stop and target. Positive out-of-sample status requires at least 20 holdout trades. Sequential windows and sensitivity runs are stability diagnostics, not automatic parameter optimization or proof of a live edge.

## Investing experience

Invest is wired to verified holdings instead of placeholder values. It retrieves current Webull positions when a brokerage connection is available. If no holdings source is connected, ZAR asks the user to either connect the brokerage account or provide a statement through the canonical ZCOS Upload flow. The UI never invents a balance or holding.

## Shared ZCOS authorities

Identity, Memory, Knowledge, Apps, Settings, Portal transport, model access, web search, approvals, and audit remain governed by ZCOS. ZILLION presents the shared domains in its galaxy while preserving their canonical owners.

Shared-domain selections transition directly into the corresponding ZCOS authority with `galaxy=ZILLION` and `desk=CAPITAL` context. Chat uses the same ZAR identity and Upload uses the canonical ZCOS intake rather than a duplicate ZILLION pipeline.

## Current implementation status

- ZILLION celestial galaxy and seven-domain manifest: implemented.
- CAPITAL Desk: implemented.
- PROSPER Dock: implemented with the locked five-control order.
- Chat: wired to the same ZAR identity with ZILLION/CAPITAL context.
- Upload: wired to canonical ZCOS intake.
- Budget: implemented against the ZILLION budget system.
- Trade / Simulation: implemented over the existing Trading Intelligence and paper-trading systems.
- Trade / Live: implemented as a broker-connected prerequisite-driven workspace; production execution requires the explicit operator certification setting plus all live governance gates.
- Broker sandbox certification: executable Webull/Tradovate harness and mocked lifecycle evidence implemented; real sandbox/demo certification remains unconfirmed until an operator produces a successful real report.
- Invest: implemented against verified connected Webull positions, with brokerage-connect and statement-upload acquisition paths when ZAR needs a holdings source.
- Shared domains: wired to their canonical ZCOS authorities.

## Local development

1. Use Node.js 20.19 or newer (or a compatible newer release declared by the current build toolchain).
2. Copy `.env.example` to `.env` and set a random `ZILLION_CAPABILITY_SECRET` of at least 32 characters. Configure the same secret in ZAR.
3. Start the ZCOS/ZAR API on port 5000.
4. Run `npm ci` and `npm run dev` for the Capital API on port 5001.
5. In a second process, run `npm run dev:client` for the client on port 3000.

Direct anonymous entry is intentionally unavailable. Open ZAR and use its Capital link so ZCOS can issue the owner-bound launch grant. `CAPITAL_DEV_OWNER_ID` is accepted only outside production.

## Verification

```sh
npm run typecheck
npm test
npm run build
```

A GitHub Actions verification workflow also runs these commands on pushes to `main` when Actions runners are available for the repository.

## Production configuration

Deployment uses Node 22 and locked installs (`npm ci`). Startup refuses production traffic unless these are configured:

- `DATABASE_URL` and `REQUIRE_DATABASE=true`
- `ZILLION_CAPABILITY_SECRET`: a random 32+ character HMAC root shared with ZCOS
- `ZILLION_CREDENTIAL_ENCRYPTION_KEY`: a separate random 32+ character root used only for stored broker and market-data credentials
- `ZCOS_CAPABILITY_BASE_URL` and, for a separate frontend, an HTTPS `FRONTEND_URL` origin
- Client build variables `VITE_API_BASE_URL`, `VITE_ZAR_APP_URL`, and `VITE_ZCOS_PORTAL_URL`
- `ZILLION_LIVE_TRADING_CERTIFIED=false` until a separate production/security certification is complete

Keep the two server secrets distinct. The encryption key is not stored in state backups; losing it makes encrypted broker credentials unrecoverable. Changing it without a controlled re-encryption migration makes existing credentials unreadable. Store it in the deployment secret manager and a separate securely backed-up password manager, never in Git or chat.

`/health` is process liveness. `/health/ready` additionally requires PostgreSQL and all canonical tables; Render uses it for health checks. Production startup applies additive migrations and encrypts legacy plaintext integration, Tradovate, and market-data credentials before listening. CORS is limited to the configured frontend origin and supports the order `Idempotency-Key`. API/auth responses are `no-store`, and HTTP logs contain request IDs, paths without query strings, status, and duration—not bodies, cookies, or authorization headers.

### Backup and recovery runbook

Create and verify a logical backup with an operator-held `DATABASE_URL`:

```sh
npm run backup:create -- /secure/encrypted/zillion-backups
npm run backup:verify -- /secure/encrypted/zillion-backups/<backup-file>.json
```

The backup covers `trading_state`, `budget_state`, `capital_migration_batches`, and consumed `auth_grant_nonces`. Rows are deterministic, counted, and SHA-256 checked; the file and sidecar checksum are created with owner-only permissions. Backups contain sensitive financial and encrypted credential records: encrypt the destination, restrict access, copy them off the database/host provider, monitor scheduled jobs, and test retention. Checksums detect accidental corruption; they are not a digital signature.

Before production certification, perform a restore drill into an isolated Neon branch or staging database using provider point-in-time recovery. Point a staging deployment at that restored database with the same credential-encryption key and `ZILLION_LIVE_TRADING_CERTIFIED=false`; require `/health/ready`, verify representative owner reads, then create a staging backup and compare its per-table counts with the verified source backup. Never test recovery by overwriting the only production copy.

The repository provides backup creation and integrity verification, but it does **not** claim that an external backup schedule, off-site copy, monitoring alert, or real staging restore has already been configured or passed. Those require deployment credentials and an auditable operator. Configure database point-in-time recovery and log retention/alerts in the hosting providers as separate launch gates.

See [SPEC.md](./SPEC.md), [SANDBOX_CERTIFICATION.md](./SANDBOX_CERTIFICATION.md), and [MIGRATION_MANIFEST.md](./MIGRATION_MANIFEST.md).
