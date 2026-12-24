# OrbitPay Agent — pay-per-call API payments for AI agents on Stellar

AI agents increasingly call paid APIs, but subscriptions and credit cards were built for humans.
An agent needs to pay small amounts per call, automatically, with proof.

OrbitPay Agent is a pay-per-call payment gateway for AI agents on **Stellar testnet**.
An API provider prices an endpoint per call. An agent calls it, receives an HTTP 402
payment challenge (price, pay-to account, memo nonce), pays on Stellar, retries with the
transaction hash, and gets the result — no human in the loop. Every paid call produces an
on-chain transaction hash anyone can verify.

**Proof it runs (testnet):**
- Paid call tx: [`3101c900…f9fc9`](https://stellar.expert/explorer/testnet/tx/3101c900406221c3f433834e160459d2ba80cefa27016c1638a0accc2f0f9fc9) (0.1 XLM, memo `op7899f1f036c5`, ledger 6420627)
- Provider account: `GAYJ2COADZUDJLXH2RSMGBR4KGDYO6XXCGTC5H6EJSLCC7UJZ3WP5DGE`

## How it works
1. Agent `GET /api/quote` → server replies **402** `{priceXlm, payTo, memo}`.
2. Agent submits a Stellar payment (native XLM, memo = nonce) via Horizon testnet.
3. Agent retries with `x-payment-tx` + `x-payment-memo` headers.
4. Server verifies on Horizon: memo matches, payment op pays provider ≥ price, tx not reused → **200** + result.
5. Dashboard at `/` lists paid calls with explorer links.

## How to run
Prerequisite: Node.js 18+. No API keys, no env vars to set — first run creates two
testnet accounts, funds them via Friendbot, and stores keys in `.env.local` (gitignored).

```bash
npm install && npm run demo
```

That one command starts the server, runs the agent through the full
402 → pay → 200 flow, and serves the dashboard at http://localhost:4021.
(`npm run server` / `npm run agent` run the halves separately.)

## What is finished / what is mocked
- ✅ Working: 402 challenge, real testnet payment, Horizon verification (memo + amount + replay guard), agent client, dashboard.
- 🟡 Simple by design: sample quote API returns a fixed sample price; price is a constant (0.1 XLM/call); history is in-memory.
- ❌ Not yet: Soroban escrow contract (`contracts/escrow/src/lib.rs` source included, **not deployed** — build env lacked Rust/Stellar CLI; deposit-once/meter-many is the upgrade path), mainnet, x402/MPP wire compatibility, rate limiting, security audit.
- Testnet assets have no monetary value.

## Tech stack
Node.js (no framework), `@stellar/stellar-sdk`, Horizon testnet, Friendbot. Soroban/Rust escrow source in `contracts/`.

## Repository layout
- `src/server.js` — paid API + 402 middleware + dashboard
- `src/agent.js` — autonomous agent client (call → pay → retry)
- `src/stellar.js` — testnet accounts, payment, verification
- `src/demo.js` — one-command demo
- `contracts/escrow/` — Soroban escrow/metering source (not deployed yet)

Built during Stellar Hacks: Full Orbit (Dec 2026). MIT license.
