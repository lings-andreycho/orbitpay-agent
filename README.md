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
- Soroban escrow contract: [`CDCLHG5Z7CY46RLOSTLIOSTXLS2LHW4U6MTHNYZS6V6VI7M5QX5QHEBD`](https://stellar.expert/explorer/testnet/contract/CDCLHG5Z7CY46RLOSTLIOSTXLS2LHW4U6MTHNYZS6V6VI7M5QX5QHEBD)
  - Deploy (create) tx: [`3c19e404…945d4`](https://stellar.expert/explorer/testnet/tx/3c19e404262f5e699643af1e582462adbfbc6f10469210e4a56ff1cd743945d4)
  - Smoke test: deposit 1 XLM ([`70a32d2d…a813`](https://stellar.expert/explorer/testnet/tx/70a32d2d5399b36eb03799dab59f47bdcccdc12f17e88ef4bd18fefdda4da813)), charge 0.1 XLM for one call ([`fd4082ba…73f3`](https://stellar.expert/explorer/testnet/tx/fd4082babc0b6c8ebbb6ebf7db3e69c8810aba3164269af0e81def33060373f3)), remaining escrow balance 0.9 XLM verified on-chain.

## How it works
1. Agent `GET /api/quote` → server replies **402** `{priceXlm, payTo, memo}`.
2. Agent submits a Stellar payment (native XLM, memo = nonce) via Horizon testnet.
3. Agent retries with `x-payment-tx` + `x-payment-memo` headers.
4. Server verifies on Horizon: memo matches, payment op pays provider ≥ price, tx not reused → **200** + result.
5. Dashboard at `/` lists paid calls with explorer links.

An optional escrow mode (`paymentMode: "escrow"`) instead binds the 402 challenge to an
agent deposit in the Soroban escrow contract and verifies the `charge` proof on retry;
see the honest-status section below for what is and is not finished there.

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
- ✅ Soroban escrow contract deployed on testnet (contract ID above): `deposit` / `charge` / `balance` smoke-tested with native XLM (deposit-once/meter-many path). Rebuild with `stellar contract build` in `contracts/`, redeploy + smoke-test with `STELLAR_SECRET=S... node scripts/deploy-escrow.mjs` (funded testnet account).
- 🟡 Escrow wiring (optional, mock-tested): the middleware can run in an explicit `paymentMode: "escrow"` where the 402 challenge binds agent + provider + token + amount and a paid retry is checked through `EscrowChargeVerifier` (`src/escrow.js`), with replay/payer-mismatch guards. This path is covered by mock tests only (`npm test`); the real Soroban RPC/Horizon transaction decoder (`fetchTx`) is **not yet implemented**, so escrow mode is not yet verified end-to-end against live chain data. The default HTTP demo still settles per call via Horizon.
- ⚠️ `x-payment-payer` is not authentication: in escrow mode the first request carries this header so the challenge can bind the agent, but it is a claimed identity, not a signed authorization. The escrow `charge` only requires provider auth, so this suits a trusted-provider testnet demo; production would need signed agent authorization or a provider-bound deposit/allowance.
- 🟡 Simple by design: sample quote API returns a fixed sample price; price is a constant (0.1 XLM/call); history is in-memory.
- ❌ Not yet: real escrow `fetchTx` decoder, mainnet, x402/MPP wire compatibility, rate limiting, security audit.
- Testnet assets have no monetary value.

## Tech stack
Node.js (no framework), `@stellar/stellar-sdk`, Horizon testnet, Friendbot. Soroban/Rust escrow contract in `contracts/` (soroban-sdk 30, built with Stellar CLI 30.1.0).

## Repository layout
- `src/server.js` — paid API + 402 middleware (Horizon default, optional escrow mode) + dashboard
- `src/escrow.js` — escrow charge verifier adapter (mock-tested; real `fetchTx` decoder pending)
- `test/` — escrow adapter + wiring tests (`npm test`, all mock, no network/keys)
- `src/agent.js` — autonomous agent client (call → pay → retry)
- `src/stellar.js` — testnet accounts, payment, verification
- `src/demo.js` — one-command demo
- `contracts/escrow/` — Soroban escrow/metering contract (deployed on testnet, ID above)
- `scripts/deploy-escrow.mjs` — deploy + smoke-test the escrow contract

Built during Stellar Hacks: Full Orbit (Dec 2026). MIT license.
