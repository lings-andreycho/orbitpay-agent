import http from "node:http";
import crypto from "node:crypto";

// OrbitPay Agent — paid API + 402 payment middleware (Stellar testnet).
//
// Spec (Bonney, 2026-12-24): the 402 challenge carries the full terms
// {amount, asset, payTo, memo, resource, expiresAt, network:"testnet"} and
// the memo nonce is bound server-side to that challenge, so a proof is only
// accepted for the exact resource/amount/asset/payee it was issued for.
// Proof = tx hash + same memo. Rejected: underpayment, wrong asset/payee,
// memo/resource/payer mismatch, unknown/failed/unconfirmed tx, non-testnet,
// replay (including concurrent retries — only one wins). Overpayment is
// accepted and the excess logged (no automatic refund). Challenge TTL is
// 5 minutes; a retry after expiry is accepted when the transaction time is
// <= expiry + 2 minutes, single use, retry time itself unbounded.
//
// The chain lookup is a separate verifier interface (src/stellar.js:
// createHorizonVerifier for Horizon testnet, escrow integration locked by
// Bonney). Tests inject a mock verifier, so this module needs no SDK,
// network, keys, or secrets to test.

export const PRICE_XLM = 0.1;
export const PRICE_AMOUNT = "0.1"; // string decimal, never float math
export const ASSET = "XLM";
export const NETWORK = "testnet";
export const CHALLENGE_TTL_SECONDS = 300;
export const EXPIRY_GRACE_SECONDS = 120;

export const UNPAID = "unpaid";
export const PROOF_INVALID = "proof_invalid";
export const REPLAY = "replay";
export const EXPIRED = "expired";
export const ACCEPTED = "accepted";

const DECIMAL_RE = /^\d+(\.\d{1,7})?$/; // Stellar amounts: max 7 decimals

// Parse a positive decimal string to integer stroops (BigInt). Floats and
// exponent notation are rejected so money never goes through binary floats.
export function parseAmountToStroops(value) {
  if (typeof value !== "string" || !DECIMAL_RE.test(value)) return null;
  const [whole, frac = ""] = value.split(".");
  const stroops = BigInt(whole) * 10_000_000n + BigInt(frac.padEnd(7, "0"));
  return stroops > 0n ? stroops : null;
}

export function formatStroops(stroops) {
  const whole = stroops / 10_000_000n;
  const frac = (stroops % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

export class PaymentMiddleware {
  // verifier: { async getTx(txHash) -> record | null }
  // record: {txHash, amount (string), asset, payTo, memo, payer, network,
  //          status: "confirmed"|"failed"|"pending", timestamp (epoch s),
  //          resource?}
  constructor({ asset = ASSET, payTo, verifier, escrowVerifier = null, escrowToken = null, paymentMode = null, network = NETWORK, clock = () => Date.now() / 1000 }) {
    if (!payTo) throw new Error("payTo required");
    const hasHorizonVerifier = Boolean(verifier?.getTx);
    const hasEscrowVerifier = Boolean(escrowVerifier);
    if (!hasHorizonVerifier && !hasEscrowVerifier) throw new Error("verifier with getTx() or escrowVerifier required");
    // If both payment paths are wired in, the active one must be chosen
    // explicitly; escrow must never silently win over Horizon (or the
    // reverse) just because both objects happen to be present.
    if (paymentMode !== null && paymentMode !== "escrow" && paymentMode !== "horizon")
      throw new Error("paymentMode must be 'escrow' or 'horizon'");
    if (hasHorizonVerifier && hasEscrowVerifier && !paymentMode)
      throw new Error("paymentMode required when both verifier and escrowVerifier are provided: choose 'escrow' or 'horizon'");
    this.paymentMode = paymentMode ?? (hasEscrowVerifier ? "escrow" : "horizon");
    if (this.paymentMode === "escrow" && !hasEscrowVerifier)
      throw new Error("escrowVerifier required for paymentMode 'escrow'");
    if (this.paymentMode === "horizon" && !hasHorizonVerifier)
      throw new Error("verifier with getTx() required for paymentMode 'horizon'");
    if (this.paymentMode === "escrow" && !escrowToken) throw new Error("escrowToken required with escrowVerifier");
    this.escrowVerifier = escrowVerifier;
    this.escrowToken = escrowToken;
    this.asset = asset;
    this.payTo = payTo;
    this.verifier = verifier;
    this.network = network;
    this.clock = clock;
    this.challenges = new Map(); // memo -> challenge (server-side binding)
    this.used = new Set(); // `${txHash}:${memo}` already accepted
    this.logs = []; // categories only, no secrets
    this._queue = Promise.resolve(); // mutex: check+mark-used is atomic
  }

  _log(category, { memo = null, txHash = null, reason = "", excess = null } = {}) {
    this.logs.push({ category, memo, txHash, reason, excess, at: this.clock() });
  }

  // The challenge asset must describe the token actually charged: "XLM"
  // only when escrowToken is the expected native-asset contract, otherwise
  // the token contract id itself (same rule as the escrow record).
  _escrowAsset() {
    const nativeToken = this.escrowVerifier?.nativeTokenContractId;
    return nativeToken && this.escrowToken === nativeToken ? "XLM" : this.escrowToken;
  }

  issueChallenge({ amount = PRICE_AMOUNT, resource, payer = null, agent = null }) {
    if (parseAmountToStroops(amount) === null) throw new Error(`invalid amount: ${amount}`);
    if (!resource) throw new Error("resource required");
    if (this.paymentMode === "escrow") {
      // Escrow charge args bind agent+provider+token+amount exactly, and
      // the charge must happen after issuance, so the agent identity has
      // to be known at 402 time (x-payment-payer on the first request),
      // not only on the paid retry.
      const who = agent ?? payer;
      if (!who) throw new Error("payer/agent required for escrow challenge");
      const c = this.escrowVerifier.issueChallenge({
        resource, agent: who, provider: this.payTo, token: this.escrowToken, amount,
      });
      this._log(UNPAID, { memo: c.memo, reason: "escrow challenge issued" });
      return {
        amount: c.amount, amountStroops: c.amountStroops, asset: this._escrowAsset(),
        payTo: this.payTo, memo: c.memo, nonce: c.nonce, resource: c.resource,
        expiresAt: c.expiresAt, network: c.network, paymentMode: this.paymentMode,
        escrowContractId: c.contractId, escrowFunction: c.function, token: c.token,
      };
    }
    const challenge = {
      amount,
      asset: this.asset,
      payTo: this.payTo,
      // Stellar text memo limit is 28 bytes; "op" + 16 hex = 18.
      memo: "op" + crypto.randomBytes(8).toString("hex"),
      resource,
      expiresAt: Math.floor(this.clock()) + CHALLENGE_TTL_SECONDS,
      network: this.network,
      paymentMode: this.paymentMode,
    };
    this.challenges.set(challenge.memo, challenge);
    this._log(UNPAID, { memo: challenge.memo, reason: "challenge issued" });
    return { ...challenge };
  }

  // Serialized so two concurrent retries with the same proof cannot both
  // pass the replay check before either marks it used.
  verifyProof(proof) {
    const run = this._queue.then(() => this._verifyProof(proof));
    this._queue = run.catch(() => {});
    return run;
  }

  async _verifyProof({ txHash = null, memo = null, payer = null, resource = null } = {}) {
    const reject = (status, reason) => {
      this._log(status, { memo, txHash, reason });
      return { ok: false, status, reason };
    };
    if (!txHash || !memo) return reject(UNPAID, "belum bayar: bukti kosong");
    if (this.paymentMode === "escrow") {
      // The paid retry must carry the payer too: a matching nonce+txHash
      // alone is not enough. Reject before verifyProof so a payer-less
      // retry does not consume the single-use nonce/txHash binding.
      if (!payer) return reject(PROOF_INVALID, "pembayar wajib dibawa pada retry escrow (x-payment-payer kosong)");
      // Check payer before verifyProof: a mismatch must not consume the
      // single-use nonce/txHash binding.
      const bound = this.escrowVerifier.challenges?.get(memo);
      if (bound && bound.agent !== payer)
        return reject(PROOF_INVALID, "pembayar tidak cocok");
      const v = await this.escrowVerifier.verifyProof({ txHash, nonce: memo, resource });
      if (!v.ok) return reject(v.status, v.reason);
      this._log(ACCEPTED, { memo, txHash });
      return { ok: true, status: ACCEPTED, amount: v.record.amount, excess: null, payer: v.record.payer };
    }
    if (this.used.has(`${txHash}:${memo}`)) return reject(REPLAY, "bukti sudah pernah dipakai");

    const challenge = this.challenges.get(memo);
    if (!challenge) return reject(PROOF_INVALID, "memo tidak dikenal / tidak terikat tantangan server");
    if (resource !== null && resource !== challenge.resource)
      return reject(PROOF_INVALID, "resource tidak cocok dengan tantangan");

    const tx = await this.verifier.getTx(txHash);
    if (!tx) return reject(PROOF_INVALID, "hash tidak ada");
    if (tx.status !== "confirmed") return reject(PROOF_INVALID, `transaksi ${tx.status}, belum terkonfirmasi`);
    if (tx.network !== NETWORK || challenge.network !== NETWORK)
      return reject(PROOF_INVALID, "jaringan bukan testnet");
    if (tx.memo !== memo) return reject(PROOF_INVALID, "memo tidak cocok");
    if (tx.resource != null && tx.resource !== challenge.resource)
      return reject(PROOF_INVALID, "resource transaksi tidak cocok");
    if (payer !== null && tx.payer !== payer) return reject(PROOF_INVALID, "pembayar tidak cocok");
    if (tx.asset !== challenge.asset) return reject(PROOF_INVALID, "aset salah");
    if (tx.payTo !== challenge.payTo) return reject(PROOF_INVALID, "tujuan salah");

    const paid = parseAmountToStroops(tx.amount);
    if (paid === null) return reject(PROOF_INVALID, "nominal transaksi tidak valid");
    const required = parseAmountToStroops(challenge.amount);
    if (paid < required) return reject(PROOF_INVALID, "nominal kurang");

    // Grace is judged on transaction time, not retry time (Bonney-locked):
    // tx <= expiry + 2 min is accepted once, however late the retry arrives.
    if (!(tx.timestamp <= challenge.expiresAt + EXPIRY_GRACE_SECONDS))
      return reject(EXPIRED, "waktu transaksi lewat expiry + tenggang 2 menit; minta tantangan baru");

    this.used.add(`${txHash}:${memo}`);
    const excess = paid > required ? formatStroops(paid - required) : null;
    this._log(ACCEPTED, { memo, txHash, excess });
    return { ok: true, status: ACCEPTED, amount: tx.amount, excess, payer: tx.payer };
  }
}

export const history = [];

export async function startServer(port = 4021, opts = {}) {
  let { providerPub, verifier, balanceFn, escrowVerifier, escrowToken } = opts;
  if (!providerPub || (!verifier && !escrowVerifier)) {
    // Real path: testnet keys + Horizon verifier from src/stellar.js.
    // Dynamic import keeps the middleware testable without the SDK installed.
    const stellar = await import("./stellar.js");
    if (!providerPub) providerPub = (await stellar.ensureKeys()).provider.publicKey();
    if (!verifier && !escrowVerifier) verifier = stellar.createHorizonVerifier({ payTo: providerPub });
    balanceFn ??= stellar.balance;
  }
  const middleware = new PaymentMiddleware({ payTo: providerPub, verifier, escrowVerifier, escrowToken, paymentMode: opts.paymentMode ?? null, clock: opts.clock });

  const srv = http.createServer(async (req, res) => {
    const send = (code, body, type = "application/json") => {
      res.writeHead(code, { "content-type": type });
      res.end(type === "application/json" ? JSON.stringify(body) : body);
    };
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/") {
      const rows = history.map(h => `<tr><td>${h.time}</td><td>${h.amount} XLM</td><td><a href="https://stellar.expert/explorer/testnet/tx/${h.tx}">${h.tx.slice(0, 12)}…</a></td></tr>`).join("");
      const bal = balanceFn ? await balanceFn(providerPub).catch(() => "?") : "?";
      return send(200, `<!doctype html><title>OrbitPay Agent</title><h1>OrbitPay Agent — pay-per-call API on Stellar testnet</h1>
<p>Provider: <code>${providerPub}</code> · Price: ${PRICE_XLM} XLM/call · Balance: ${bal} XLM</p>
<table border=1 cellpadding=6><tr><th>Time</th><th>Paid</th><th>Tx</th></tr>${rows || "<tr><td colspan=3>No paid calls yet — run the agent</td></tr>"}</table>`, "text/html");
    }
    if (url.pathname === "/api/quote") {
      const txHash = req.headers["x-payment-tx"], memo = req.headers["x-payment-memo"];
      if (!txHash || !memo) {
        try {
          return send(402, { error: "payment required", ...middleware.issueChallenge({ resource: url.pathname, payer: req.headers["x-payment-payer"] ?? null }) });
        } catch (e) {
          return send(402, { error: "payment required", reason: e.message });
        }
      }
      const v = await middleware.verifyProof({
        txHash, memo,
        payer: req.headers["x-payment-payer"] ?? null,
        resource: url.pathname,
      }).catch(e => ({ ok: false, status: PROOF_INVALID, reason: e.message }));
      if (!v.ok) {
        // Only an expired proof earns a fresh challenge; invalid/replayed
        // proofs get none, so a client cannot be nudged into paying again.
        const body = { error: "payment not accepted", category: v.status, reason: v.reason };
        if (v.status === EXPIRED) {
          // Guard the fresh challenge: in escrow mode issuing one needs a
          // payer, and a payer-less expired retry must get a clean 402,
          // never an exception escaping the HTTP handler.
          try {
            Object.assign(body, middleware.issueChallenge({ resource: url.pathname, payer: req.headers["x-payment-payer"] ?? null }));
          } catch (e) {
            body.freshChallengeError = e.message;
          }
        }
        return send(402, body);
      }
      history.push({ time: new Date().toISOString(), amount: v.amount, tx: txHash });
      return send(200, { quote: "XLM/USD sample quote", price: 0.42, paidTx: txHash, explorer: `https://stellar.expert/explorer/testnet/tx/${txHash}` });
    }
    send(404, { error: "not found" });
  });
  await new Promise(r => srv.listen(port, r));
  console.log(`OrbitPay server http://localhost:${port} provider=${providerPub}`);
  srv.middleware = middleware;
  return srv;
}
if (import.meta.url === `file://${process.argv[1]}`) startServer();
