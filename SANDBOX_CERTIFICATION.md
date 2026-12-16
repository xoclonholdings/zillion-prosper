# Sandbox certification runbook

This runbook certifies one Webull sandbox or Tradovate demo order lifecycle. It does not certify live trading, a strategy edge, account-wide risk, cash/position/fee accounting, or a flat account.

**Current repository status:** the adapters, harness, and broker-shaped mocked tests are implemented. No real Webull or Tradovate sandbox/demo certification has occurred yet. A real `certified` report must be produced by the operator before this step is complete.

## Safety boundary

- Use only a dedicated Webull sandbox or Tradovate demo account. Never substitute production/live credentials or endpoints.
- Keep `ZILLION_LIVE_TRADING_CERTIFIED=false`. The certification harness never changes this setting.
- Use one whole share for Webull or one contract for Tradovate. Select a valid, deliberately non-marketable BUY limit price so the order is expected to rest rather than fill. The operator must verify the symbol/contract, tick rules, and price; the harness does not invent a quote.
- A fill, rejection, or any other terminal state before cancellation fails certification. An unexpected fill is not a successful cancellation test.
- Stop other automation in the certification account. Exact order IDs prevent fuzzy matching, but they do not make unrelated account activity safe.
- Never paste broker passwords, app secrets, access tokens, or private keys into Git, chat, command-line arguments, or certification JSON.

## Prerequisites

1. Use Node.js 20.19 or newer and run `npm ci`.
2. Configure `.env` with the canonical PostgreSQL `DATABASE_URL`, `REQUIRE_DATABASE=true`, and a random 32+ character `ZILLION_CREDENTIAL_ENCRYPTION_KEY`. PostgreSQL is required for meaningful cross-instance idempotency evidence; the development JSON fallback is not a substitute.
3. Confirm `ZILLION_LIVE_TRADING_CERTIFIED=false`.
4. Store the sandbox/demo credentials through the existing server-side integration flow. The CLI reads stored credentials and does not accept passwords or secrets as arguments.
5. For Webull, save sandbox mode, the exact sandbox account ID, and the official `api.sandbox.webull.com` endpoint. The pinned flow cannot fall through to `api.webull.com`.
6. For Tradovate, save demo credentials. Certification uses only `https://demo.tradovateapi.com/v1`, retrieves the real account list, and binds the order to the exact numeric account ID and broker-returned account specification.
7. Run local verification before using broker credentials:

```sh
npm run typecheck
npm test
npm run build
```

Tradovate username, password, CID, and SEC values are AES-256-GCM encrypted at rest. Legacy plaintext records are migrated at startup. Authentication tokens are cached by owner, environment, and a fingerprint of the complete credential configuration; changing credentials or environment invalidates reuse.

## 1. Preflight only

Preflight calls the real sandbox/demo account-list endpoint. It does not create an order intent and does not submit or cancel an order.

Webull example:

```sh
npm run certify:sandbox -- \
  --provider webull \
  --user-id <durable-owner-id> \
  --account-id <exact-sandbox-account-id> \
  --symbol <valid-stock-symbol> \
  --limit-price <valid-non-marketable-limit>
```

Tradovate example:

```sh
npm run certify:sandbox -- \
  --provider tradovate \
  --user-id <durable-owner-id> \
  --account-id <exact-numeric-demo-account-id> \
  --account-spec <optional-expected-account-name> \
  --symbol <active-futures-contract> \
  --limit-price <valid-non-marketable-limit>
```

A successful preflight writes `status: "preflight_only"`, `certified: false`, and one passing `environment_and_exact_account` check. If the exact account is absent, or the saved environment differs from the pinned environment, preflight fails closed.

## 2. Submit one sandbox/demo certification order

Only after preflight succeeds and the operator independently approves this specific sandbox/demo test, repeat the command with `--confirm-sandbox-order`:

```sh
npm run certify:sandbox -- \
  --provider webull \
  --user-id <durable-owner-id> \
  --account-id <exact-sandbox-account-id> \
  --symbol <valid-stock-symbol> \
  --limit-price <valid-non-marketable-limit> \
  --confirm-sandbox-order
```

For Tradovate, use the corresponding Tradovate preflight arguments plus `--confirm-sandbox-order`.

The confirmed flow must pass all of these checks:

1. Real environment and exact-account preflight.
2. Creation of one durable owner/provider/account/environment-bound order intent.
3. One broker submission with a stable client order ID. New Webull IDs are deterministic 32-character values; Tradovate `clOrdId` is only a reconciliation label.
4. Same-intent replay without a second broker submission.
5. Fail-closed handling of rejected or `unknown` submission outcomes.
6. Exact order detail and exact-ID reconciliation. Tradovate detail must also match the pinned account and `clOrdId`.
7. A non-terminal order that actually requires cancellation.
8. One cancellation request. An acknowledgment alone is not proof of cancellation.
9. Exact current detail showing terminal `cancelled` status. `filled` and `rejected` do not pass this check.
10. Final durable reconciliation to `cancelled`.

The command exits nonzero when the report status is `failed`. `preflight_only` is not a certification success.

## Timing and evidence

Optional flags:

- `--timeout-ms <0-120000>`: total wait per order-status polling phase; default `20000`.
- `--poll-interval-ms <1-10000>`: delay between exact detail requests; default `1000`.
- `--output <directory>`: evidence directory; default `.certification/`.
- `--intent-id <stable-id>`: explicit durable intent ID for correlation or recovery inspection. Omit it for a normal fresh certification run.

Evidence is written as owner-only JSON. `.certification/` is excluded from Git. Reports contain whitelisted metadata and check results, not credential values, authentication tokens, raw broker response bodies, or complete order payloads. They still contain sensitive owner/account identifiers and order metadata, so store them securely and restrict access.

Report semantics:

- `certified`: every required check passed and exact terminal cancellation was reconciled for this run.
- `failed`: certification did not pass, even when cleanup later reached a terminal state.
- `preflight_only`: exact-account connectivity passed, but no order lifecycle was attempted.
- `cleanupConfirmed: true`: the observed certification order reached a terminal state. On a failed report this can include a fill or rejection; it does not imply successful cancellation or a flat account.
- `cleanupConfirmed: false`: cleanup remains unresolved or unproven. Inspect the exact broker order manually before any new order.

## Unknown outcomes and recovery

A transport timeout, ambiguous server response, or missing exact acknowledgment becomes `unknown`. ZILLION does not blindly resubmit. The harness replays only the durable local intent to prove that no second broker call occurs, then attempts bounded exact-ID lookup and cleanup when possible.

If the process stops or a run fails:

1. Do not submit a replacement order.
2. Query the original client/broker order ID in the pinned sandbox/demo account.
3. If it is working, cancel it through the broker and confirm exact terminal detail.
4. Reconcile cash, positions, and orders manually; a terminal order does not prove the account is flat.
5. Reusing the old `--intent-id` cannot turn an earlier attempt into a fresh one-submission certification. After the original order is fully resolved, use a fresh intent for a new complete run.

## What remains after certification

A real sandbox/demo `certified` report completes only this adapter lifecycle gate. Production execution still requires realistic simulation and strategy evidence, reconciled account-wide cash/position/risk controls, kill-switch drills, deployment/security evidence, and a separate explicitly approved and tightly capped live canary. None of those is enabled by this runbook.
