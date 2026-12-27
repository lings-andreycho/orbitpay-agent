import crypto from "node:crypto";
import { parseAmountToStroops, formatStroops } from "./server.js";

// OrbitPay escrow charge verifier adapter (draft Monet, 2026-12-27).
// Mock-first: no SDK, network, keys, modal, or mainnet in this module.
// The chain lookup is injected as fetchTx(txHash) so Bonney's Soroban RPC /
// Horizon decoding can be wired in later without changing the binding rules.
//
// Bonney's escrow contract (Stellar testnet):
//   charge(env, agent: Address, provider: Address, token: Address, amount: i128)
// Provider must auth; the contract checks the escrow balance for
// (agent, token), debits it, and transfers `amount` (smallest unit;
// 0.1 XLM = 1_000_000 stroops) of `token` to provider. There is NO
// memo/nonce/resource binding in the contract parameters and no special
// return/event, so the 402 binding lives entirely server-side here:
//   - issueChallenge stores {nonce, resource, agent, provider, token,
//     amount, issuedAt, expiry} on the server;
//   - verifyProof binds that nonce to exactly one txHash, atomically
//     (serialized queue, same pattern as PaymentMiddleware);
//   - txHash and nonce are each single-use, so an identical charge
//     (same agent/provider/token/amount) made for another call cannot be
//     replayed against a second challenge just because the args match.
// Known limit of a contract without nonce binding: whichever challenge
// presents a matching txHash first consumes it. Nonces must therefore
// only be handed to the agent expected to pay that challenge.
//
// fetchTx(txHash) must resolve to null for an unknown hash, or a decoded
// transaction in the locked shape (Bonney QC, 2026-12-27):
//   {
//     txHash,                       // REQUIRED string, must equal the
//                                   // presented hash exactly (missing or
//                                   // empty is rejected, never assumed)
//     network: "testnet",           // REQUIRED, must equal ESCROW_NETWORK
//                                   // exactly (missing/empty rejected)
//     status: "confirmed"|"failed"|"pending",  // or successful: boolean;
//                                   // only confirmed/successful passes
//     timestamp,                    // ledger close time, epoch seconds or
//                                   // ISO string; aliases ledgerCloseTime /
//                                   // ledger_close_time / createdAt /
//                                   // created_at are accepted for decoders
//     contractId,                   // invoked contract, must equal the
//                                   // configured escrow contract id
//     function: "charge",           // or functionName; must be "charge"
//     args: { agent, provider, token, amountStroops },
//                                   // agent/provider/token must match the
//                                   // challenge exactly; amountStroops is
//                                   // the i128 smallest unit as string |
//                                   // bigint | safe integer and must match
//                                   // exactly (legacy alias: args.amount;
//                                   // if both are present they must agree)
//     transfers?: [{ token, to, amount, from? }],
//                                   // optional decoded token transfers
//   }
// An `invocations: [{contractId, function, args}]` array is also accepted;
// the matching charge invocation is picked from it. When `transfers` is
// present (an array, even empty) an exactly matching transfer is required:
// token and amountStroops equal to the challenge, `to` = provider, and
// `from` = escrow contract when the decoder surfaces it. When `transfers`
// is absent, a successful charge invocation with exactly matching args is
// the primary on-chain proof on its own.
//
// Charge timing (Bonney QC): the charge tx must occur AFTER the challenge
// was issued (tx timestamp >= issuedAt), allowing only a small clock-skew
// tolerance (ESCROW_CLOCK_SKEW_TOLERANCE_SECONDS, default 30s, configurable
// via clockSkewSeconds) for ledger-close-time vs server-clock drift.
// Without this, an old, still-unused identical charge could be bound to a
// fresh nonce. A charge older than issuedAt - tolerance is proof_invalid
// and consumes neither nonce nor txHash.
//
// Middleware integration: the agent retry carries {txHash, nonce} (the
// nonce is the challenge `memo` field); on the escrow path the middleware
// calls escrowVerifier.verifyProof({txHash, nonce, resource}). This is a
// separate path from the Horizon verifier (src/stellar.js
// createHorizonVerifier), which keeps verifying classic payments by memo.
// src/server.js is unchanged in this draft; wiring the escrow path into
// the HTTP middleware is the integration step on Bonney's side.
//
// Demo limitation: challenges/bindings are in-memory only. After a server
// restart, challenges issued before the restart are unknown and their
// proofs are rejected (nonce tidak dikenal); a fresh challenge must be
// issued, and the issuedAt check then also stops pre-restart charges from
// being bound to it.

export const ESCROW_CONTRACT_ID =
  "CDCLHG5Z7CY46RLOSTLIOSTXLS2LHW4U6MTHNYZS6V6VI7M5QX5QHEBD";
export const ESCROW_NETWORK = "testnet";
export const ESCROW_CHALLENGE_TTL_SECONDS = 300;
export const ESCROW_EXPIRY_GRACE_SECONDS = 120;
// Small clock-skew tolerance for the charge-after-issue check: a charge
// whose ledger close time is at most this many seconds before issuedAt is
// still accepted (ledger time vs server clock drift); anything older is
// an old charge and is rejected. Configurable per verifier.
export const ESCROW_CLOCK_SKEW_TOLERANCE_SECONDS = 30;
// Expected native-asset (XLM) token contract id on Stellar testnet, per
// Bonney. This is the expected configuration value, not a forced constant:
// pass nativeTokenContractId to override it, or null to disable the "XLM"
// asset label entirely.
export const ESCROW_NATIVE_TOKEN_CONTRACT_ID_TESTNET =
  "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

export const ESCROW_ACCEPTED = "accepted";
export const ESCROW_PROOF_INVALID = "proof_invalid";
export const ESCROW_REPLAY = "replay";
export const ESCROW_EXPIRED = "expired";
export const ESCROW_UNPAID = "unpaid";

// i128 amount from the chain: accept string | bigint | safe integer only.
// Floats are rejected so money never goes through binary floating point.
function toStroopsBigInt(value) {
  if (typeof value === "bigint") return value;
  if (typeof value === "string" && /^-?\d+$/.test(value)) return BigInt(value);
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  return null;
}

export class EscrowChargeVerifier {
  // contractId: Bonney's escrow contract id on testnet.
  // nativeTokenContractId: expected native-asset (XLM) token contract id
  //   (default ESCROW_NATIVE_TOKEN_CONTRACT_ID_TESTNET; override or pass
  //   null to disable). Asset is only reported as "XLM" when the charge
  //   token matches it; otherwise the token address itself is reported,
  //   never assumed XLM.
  // clockSkewSeconds: tolerance for the charge-after-issue check.
  // fetchTx: async (txHash) -> decoded tx | null (injected; mock in tests).
  // nonceGenerator: () -> nonce string (injectable for collision tests;
  //   generated nonces that collide with an existing/used nonce are
  //   regenerated, never allowed to overwrite the challenges Map).
  constructor({
    contractId = ESCROW_CONTRACT_ID,
    nativeTokenContractId = ESCROW_NATIVE_TOKEN_CONTRACT_ID_TESTNET,
    fetchTx,
    clock = () => Date.now() / 1000,
    ttlSeconds = ESCROW_CHALLENGE_TTL_SECONDS,
    graceSeconds = ESCROW_EXPIRY_GRACE_SECONDS,
    clockSkewSeconds = ESCROW_CLOCK_SKEW_TOLERANCE_SECONDS,
    nonceGenerator = () => "op" + crypto.randomBytes(8).toString("hex"),
  } = {}) {
    if (!contractId) throw new Error("contractId required");
    if (typeof fetchTx !== "function") throw new Error("fetchTx(txHash) required");
    if (typeof nonceGenerator !== "function") throw new Error("nonceGenerator must be a function");
    if (!Number.isFinite(clockSkewSeconds) || clockSkewSeconds < 0)
      throw new Error("clockSkewSeconds must be a non-negative number");
    this.contractId = contractId;
    this.nativeTokenContractId = nativeTokenContractId;
    this.fetchTx = fetchTx;
    this.clock = clock;
    this.ttlSeconds = ttlSeconds;
    this.graceSeconds = graceSeconds;
    this.clockSkewSeconds = clockSkewSeconds;
    this.nonceGenerator = nonceGenerator;
    this.challenges = new Map(); // nonce -> challenge (server-side binding)
    this.usedTxHashes = new Set(); // txHash already bound to a nonce
    this.usedNonces = new Set(); // nonce already bound to a txHash
    this.bindings = new Map(); // nonce -> txHash (accepted only)
    this.logs = []; // categories only, no secrets
    this._queue = Promise.resolve(); // mutex: check+bind is atomic
  }

  _log(category, { nonce = null, txHash = null, reason = "" } = {}) {
    this.logs.push({ category, nonce, txHash, reason, at: this.clock() });
  }

  // Issue a 402 challenge bound server-side. `amount` is a decimal string
  // (e.g. "0.1"); amountStroops is its exact smallest-unit value as a
  // string so the record stays JSON-safe. The nonce doubles as the memo
  // field of the verifier record — it is a server nonce, never an
  // on-chain memo (the charge contract has no memo parameter).
  issueChallenge({ resource, agent, provider, token, amount }) {
    if (!resource) throw new Error("resource required");
    if (!agent) throw new Error("agent required");
    if (!provider) throw new Error("provider required");
    if (!token) throw new Error("token required");
    // Explicit zero/negative rejection in the adapter itself (Bonney QC):
    // do not rely solely on parseAmountToStroops returning null.
    const amountText = typeof amount === "string" ? amount.trim() : amount;
    if ((typeof amountText === "number" && amountText <= 0)
        || (typeof amountText === "string"
          && (/^-\d/.test(amountText) || /^0+(\.0+)?$/.test(amountText))))
      throw new Error(`amount must be positive: ${amount}`);
    const amountStroops = parseAmountToStroops(amount);
    if (amountStroops === null || amountStroops <= 0n)
      throw new Error(`invalid amount: ${amount}`);
    const issuedAt = Math.floor(this.clock());
    // Regenerate on collision with a live challenge or an already-used
    // nonce: a fresh challenge must never overwrite an existing binding.
    let nonce = this.nonceGenerator();
    while (!nonce || this.challenges.has(nonce) || this.usedNonces.has(nonce)
        || this.bindings.has(nonce))
      nonce = this.nonceGenerator();
    const challenge = {
      nonce,
      resource,
      agent,
      provider,
      token,
      amount,
      amountStroops: amountStroops.toString(),
      contractId: this.contractId,
      function: "charge",
      issuedAt,
      expiresAt: issuedAt + this.ttlSeconds,
      network: ESCROW_NETWORK,
    };
    this.challenges.set(challenge.nonce, challenge);
    this._log(ESCROW_UNPAID, { nonce: challenge.nonce, reason: "challenge issued" });
    return { ...challenge, memo: challenge.nonce };
  }

  // Serialized so two concurrent presentations of the same txHash/nonce
  // cannot both pass the single-use check before either binds.
  verifyProof(proof) {
    const run = this._queue.then(() => this._verifyProof(proof));
    this._queue = run.catch(() => {});
    return run;
  }

  async _verifyProof({ txHash = null, nonce = null, memo = null, resource = null } = {}) {
    nonce ??= memo; // proof may carry the nonce in the memo field
    const reject = (status, reason) => {
      this._log(status, { nonce, txHash, reason });
      return { ok: false, status, reason };
    };
    if (!txHash || !nonce) return reject(ESCROW_UNPAID, "belum bayar: bukti kosong");
    if (this.usedTxHashes.has(txHash)) return reject(ESCROW_REPLAY, "txHash sudah pernah dipakai");
    if (this.usedNonces.has(nonce)) return reject(ESCROW_REPLAY, "nonce sudah pernah dipakai");

    const challenge = this.challenges.get(nonce);
    if (!challenge) return reject(ESCROW_PROOF_INVALID, "nonce tidak dikenal / tidak terikat tantangan server");
    if (resource !== null && resource !== challenge.resource)
      return reject(ESCROW_PROOF_INVALID, "resource tidak cocok dengan tantangan");

    let tx;
    try {
      tx = await this.fetchTx(txHash);
    } catch (err) {
      // RPC/lookup failure is not proof either way: reject without
      // consuming nonce or txHash, and never disguise the error as a
      // verified (or fabricated) transaction. The same proof may be
      // presented again once the lookup recovers.
      return reject(ESCROW_PROOF_INVALID,
        `lookup transaksi gagal, bukti belum terverifikasi: ${err?.message ?? err}`);
    }
    if (!tx) return reject(ESCROW_PROOF_INVALID, "hash tidak ada");
    // Decoder output must carry txHash and network exactly (Bonney QC):
    // missing/empty values are rejected, never assumed to match.
    if (!tx.txHash || tx.txHash !== txHash)
      return reject(ESCROW_PROOF_INVALID, "hash transaksi tidak cocok / tidak dibawa decoder");
    if (!tx.network || tx.network !== ESCROW_NETWORK)
      return reject(ESCROW_PROOF_INVALID, "jaringan tidak dibawa decoder / bukan testnet");
    const rawStatus = typeof tx.status === "string" ? tx.status.toLowerCase() : tx.status;
    const status = rawStatus === "success" || rawStatus === "succeeded" ? "confirmed"
      : rawStatus ?? (tx.successful === true ? "confirmed" : tx.successful === false ? "failed" : null);
    if (status !== "confirmed")
      return reject(ESCROW_PROOF_INVALID, `transaksi ${status ?? "tidak diketahui"}, belum terkonfirmasi`);

    // Pick the charge invocation: top-level fields or invocations array.
    const invocations = Array.isArray(tx.invocations) && tx.invocations.length
      ? tx.invocations
      : [{ contractId: tx.contractId, function: tx.function ?? tx.functionName, args: tx.args }];
    const invocation = invocations.find(
      i => i.contractId === this.contractId && (i.function ?? i.functionName) === "charge",
    );
    if (!invocation)
      return reject(ESCROW_PROOF_INVALID, "bukan invoke charge pada kontrak escrow yang diharapkan");

    const args = invocation.args ?? {};
    if (args.agent !== challenge.agent) return reject(ESCROW_PROOF_INVALID, "agent tidak cocok");
    if (args.provider !== challenge.provider) return reject(ESCROW_PROOF_INVALID, "provider tidak cocok");
    if (args.token !== challenge.token) return reject(ESCROW_PROOF_INVALID, "token tidak cocok");
    const paidStroops = toStroopsBigInt(args.amountStroops ?? args.amount);
    if (paidStroops === null) return reject(ESCROW_PROOF_INVALID, "nominal charge tidak valid");
    if (args.amountStroops != null && args.amount != null
        && toStroopsBigInt(args.amount) !== paidStroops)
      return reject(ESCROW_PROOF_INVALID, "amountStroops dan amount tidak sepakat");
    if (paidStroops !== BigInt(challenge.amountStroops))
      return reject(ESCROW_PROOF_INVALID, "nominal charge tidak persis sama dengan tantangan");

    // When the decoder surfaces token transfers, require the matching
    // transfer to the provider as the second half of the on-chain proof.
    if (tx.transfers != null) {
      if (!Array.isArray(tx.transfers))
        return reject(ESCROW_PROOF_INVALID, "transfers bukan array");
      const transfer = tx.transfers.find(
        t => t.token === challenge.token && t.to === challenge.provider
          && toStroopsBigInt(t.amountStroops ?? t.amount) === paidStroops
          && (t.from == null || t.from === this.contractId),
      );
      if (!transfer) return reject(ESCROW_PROOF_INVALID, "transfer token ke provider tidak cocok persis");
    }

    // Grace is judged on transaction time, not retry time (same rule as
    // the Horizon middleware): tx <= expiry + grace is accepted once.
    const rawTimestamp = tx.timestamp ?? tx.ledgerCloseTime ?? tx.ledger_close_time
      ?? tx.createdAt ?? tx.created_at;
    const timestamp = typeof rawTimestamp === "number" ? rawTimestamp : Date.parse(rawTimestamp) / 1000;
    if (!Number.isFinite(timestamp)) return reject(ESCROW_PROOF_INVALID, "timestamp transaksi tidak valid");
    // Charge must occur after the challenge was issued (small clock-skew
    // tolerance only), so an old unused identical charge cannot be bound
    // to a fresh nonce.
    if (timestamp < challenge.issuedAt - this.clockSkewSeconds)
      return reject(ESCROW_PROOF_INVALID,
        "charge terjadi sebelum tantangan diterbitkan; charge lama tidak bisa diikat ke nonce baru");
    if (!(timestamp <= challenge.expiresAt + this.graceSeconds))
      return reject(ESCROW_EXPIRED, "waktu transaksi lewat expiry + tenggang; minta tantangan baru");

    // Bind nonce <-> txHash exactly once, inside the serialized queue.
    this.usedTxHashes.add(txHash);
    this.usedNonces.add(nonce);
    this.bindings.set(nonce, txHash);

    const record = {
      txHash,
      amount: formatStroops(paidStroops),
      amountStroops: paidStroops.toString(),
      // Never conclude XLM before the token address matches the expected
      // native asset contract; otherwise report the token address itself.
      asset: this.nativeTokenContractId && challenge.token === this.nativeTokenContractId
        ? "XLM"
        : challenge.token,
      payTo: challenge.provider,
      memo: nonce, // server challenge nonce, not an on-chain memo
      payer: challenge.agent,
      network: ESCROW_NETWORK,
      status: "confirmed",
      timestamp,
      resource: challenge.resource,
    };
    this._log(ESCROW_ACCEPTED, { nonce, txHash });
    return { ok: true, status: ESCROW_ACCEPTED, record };
  }
}

export function createEscrowVerifier(opts) {
  return new EscrowChargeVerifier(opts);
}
