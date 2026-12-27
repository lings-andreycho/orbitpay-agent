// Mock tests for the escrow charge verifier adapter (src/escrow.js).
// No SDK, network, keys, modal, or mainnet: fetchTx is an in-memory mock
// returning decoded charge transactions. Run: node --test
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  EscrowChargeVerifier, createEscrowVerifier, ESCROW_CONTRACT_ID,
  ESCROW_CLOCK_SKEW_TOLERANCE_SECONDS, ESCROW_NATIVE_TOKEN_CONTRACT_ID_TESTNET,
} from "../src/escrow.js";

const AGENT = "GAGENT";
const PROVIDER = "GPROVIDER";
const NATIVE_TOKEN = "CNATIVEXLMTOKENCONTRACT";
const OTHER_TOKEN = "COTHERTOKENCONTRACT";
let now = 1_700_000_000;
const clock = () => now;

function setup({ nativeTokenContractId = NATIVE_TOKEN, clockSkewSeconds } = {}) {
  now = 1_700_000_000;
  const txs = {};
  const verifier = createEscrowVerifier({
    contractId: ESCROW_CONTRACT_ID,
    nativeTokenContractId,
    fetchTx: async h => txs[h] ?? null,
    clock,
    ...(clockSkewSeconds === undefined ? {} : { clockSkewSeconds }),
  });
  const challenge = verifier.issueChallenge({
    resource: "/api/quote", agent: AGENT, provider: PROVIDER,
    token: NATIVE_TOKEN, amount: "0.1",
  });
  return { verifier, txs, challenge };
}

// Decoded charge tx exactly matching the challenge: 0.1 XLM = 1_000_000.
function chargeTx(overrides = {}) {
  const { args: argOverrides, ...rest } = overrides;
  return {
    txHash: "hash1",
    status: "confirmed",
    timestamp: now,
    network: "testnet",
    contractId: ESCROW_CONTRACT_ID,
    function: "charge",
    args: { agent: AGENT, provider: PROVIDER, token: NATIVE_TOKEN, amount: "1000000", ...argOverrides },
    transfers: [{ token: NATIVE_TOKEN, to: PROVIDER, amount: "1000000" }],
    ...rest,
  };
}
const proof = (c, o = {}) => ({ txHash: "hash1", nonce: c.nonce, resource: "/api/quote", ...o });

test("G1 challenge binds nonce/resource/agent/provider/token/amount/expiry server-side", () => {
  const { verifier, challenge } = setup();
  assert.equal(challenge.amount, "0.1");
  assert.equal(challenge.amountStroops, "1000000");
  assert.equal(challenge.issuedAt, now);
  assert.equal(challenge.expiresAt, now + 300);
  assert.equal(challenge.memo, challenge.nonce);
  const stored = verifier.challenges.get(challenge.nonce);
  assert.deepEqual(
    { resource: stored.resource, agent: stored.agent, provider: stored.provider, token: stored.token },
    { resource: "/api/quote", agent: AGENT, provider: PROVIDER, token: NATIVE_TOKEN });
});

test("G2 exact charge accepted; record shape with server nonce as memo", async () => {
  const { verifier, txs, challenge } = setup();
  txs.hash1 = chargeTx();
  const r = await verifier.verifyProof(proof(challenge));
  assert.equal(r.ok, true);
  assert.equal(r.status, "accepted");
  assert.deepEqual(r.record, {
    txHash: "hash1", amount: "0.1", amountStroops: "1000000", asset: "XLM",
    payTo: PROVIDER, memo: challenge.nonce, payer: AGENT,
    network: "testnet", status: "confirmed", timestamp: now, resource: "/api/quote",
  });
  assert.equal(verifier.bindings.get(challenge.nonce), "hash1");
});

test("G3 replay txHash rejected, even against a second identical challenge", async () => {
  const { verifier, txs, challenge } = setup();
  txs.hash1 = chargeTx();
  assert.equal((await verifier.verifyProof(proof(challenge))).ok, true);
  // Identical charge terms for another call: same agent/provider/token/
  // amount, different nonce+resource. The same tx must not pass again.
  const second = verifier.issueChallenge({
    resource: "/api/other", agent: AGENT, provider: PROVIDER,
    token: NATIVE_TOKEN, amount: "0.1",
  });
  const r = await verifier.verifyProof({ txHash: "hash1", nonce: second.nonce, resource: "/api/other" });
  assert.equal(r.ok, false);
  assert.equal(r.status, "replay");
});

test("G4 replay nonce rejected, even with a different txHash", async () => {
  const { verifier, txs, challenge } = setup();
  txs.hash1 = chargeTx();
  txs.hash2 = chargeTx({ txHash: "hash2" });
  assert.equal((await verifier.verifyProof(proof(challenge))).ok, true);
  const r = await verifier.verifyProof(proof(challenge, { txHash: "hash2" }));
  assert.equal(r.ok, false);
  assert.equal(r.status, "replay");
});

test("G5 concurrent presentations: exactly one binds", async () => {
  const { verifier, txs, challenge } = setup();
  txs.hash1 = chargeTx();
  const results = await Promise.all([
    verifier.verifyProof(proof(challenge)),
    verifier.verifyProof(proof(challenge)),
    verifier.verifyProof(proof(challenge)),
  ]);
  assert.equal(results.filter(r => r.ok).length, 1);
  assert.equal(results.filter(r => r.status === "replay").length, 2);
});

test("G6 wrong agent / provider / token / amount rejected, nonce not consumed", async () => {
  for (const args of [
    { agent: "GOTHER" },
    { provider: "GOTHER" },
    { token: OTHER_TOKEN },
    { amount: "999999" },   // under by 1 stroop
    { amount: "2000000" },  // over: charge amount must match exactly
    { amount: 0.1 },        // float rejected
  ]) {
    const { verifier, txs, challenge } = setup();
    txs.hash1 = chargeTx({ args });
    const r = await verifier.verifyProof(proof(challenge));
    assert.equal(r.ok, false, JSON.stringify(args));
    assert.equal(r.status, "proof_invalid", JSON.stringify(args));
    // A rejected proof consumes neither nonce nor txHash: the correct
    // charge can still be presented afterwards.
    txs.hash1 = chargeTx();
    assert.equal((await verifier.verifyProof(proof(challenge))).ok, true, JSON.stringify(args));
  }
});

test("G7 failed / pending / unknown tx and wrong contract/function rejected", async () => {
  for (const o of [
    { status: "failed" },
    { status: "pending" },
    { successful: false, status: undefined },
    { contractId: "COTHERCONTRACT" },
    { function: "deposit" },
    { network: "public" },
    { transfers: [] }, // invoke without the token transfer
  ]) {
    const { verifier, txs, challenge } = setup();
    txs.hash1 = chargeTx(o);
    const r = await verifier.verifyProof(proof(challenge));
    assert.equal(r.ok, false, JSON.stringify(o));
    assert.equal(r.status, "proof_invalid", JSON.stringify(o));
  }
  const { verifier, challenge } = setup();
  assert.equal((await verifier.verifyProof(proof(challenge))).status, "proof_invalid"); // hash unknown
  assert.equal((await verifier.verifyProof(proof(challenge, { nonce: "opunknown" }))).status, "proof_invalid");
  assert.equal((await verifier.verifyProof({})).status, "unpaid");
});

test("G8 expired challenge: tx after expiry+grace rejected as expired", async () => {
  const { verifier, txs, challenge } = setup();
  txs.hash1 = chargeTx({ timestamp: challenge.expiresAt + 121 });
  const r = await verifier.verifyProof(proof(challenge));
  assert.equal(r.ok, false);
  assert.equal(r.status, "expired");
  // Boundary: tx exactly at expiry + 2min grace still accepted once.
  const s2 = setup();
  s2.txs.hash1 = chargeTx({ timestamp: s2.challenge.expiresAt + 120 });
  assert.equal((await s2.verifier.verifyProof(proof(s2.challenge))).ok, true);
});

test("G9 asset is XLM only when token matches the expected native contract", async () => {
  // Non-native token: asset reports the token address, never assumed XLM.
  const { verifier, txs } = setup();
  const challenge = verifier.issueChallenge({
    resource: "/api/quote", agent: AGENT, provider: PROVIDER,
    token: OTHER_TOKEN, amount: "0.1",
  });
  txs.hash1 = chargeTx({
    args: { token: OTHER_TOKEN },
    transfers: [{ token: OTHER_TOKEN, to: PROVIDER, amount: "1000000" }],
  });
  const r = await verifier.verifyProof(proof(challenge));
  assert.equal(r.ok, true);
  assert.equal(r.record.asset, OTHER_TOKEN);
  // No native contract configured: even the native token is not called XLM.
  const s2 = setup({ nativeTokenContractId: null });
  s2.txs.hash1 = chargeTx();
  const r2 = await s2.verifier.verifyProof(proof(s2.challenge));
  assert.equal(r2.ok, true);
  assert.equal(r2.record.asset, NATIVE_TOKEN);
});

test("G10 invocations-array shape and bigint amount accepted", async () => {
  const { verifier, txs, challenge } = setup();
  txs.hash1 = {
    txHash: "hash1", successful: true, timestamp: now, network: "testnet",
    invocations: [{
      contractId: ESCROW_CONTRACT_ID, functionName: "charge",
      args: { agent: AGENT, provider: PROVIDER, token: NATIVE_TOKEN, amount: 1_000_000n },
    }],
  };
  const r = await verifier.verifyProof(proof(challenge));
  assert.equal(r.ok, true);
  assert.equal(r.record.amountStroops, "1000000");
});

test("G11 constructor and challenge validation", () => {
  assert.throws(() => new EscrowChargeVerifier({}), /fetchTx/);
  const { verifier } = setup();
  assert.throws(
    () => verifier.issueChallenge({ resource: "/api/quote", agent: AGENT, provider: PROVIDER, token: NATIVE_TOKEN, amount: 0.1 }),
    /invalid amount/);
  assert.throws(
    () => verifier.issueChallenge({ resource: "/api/quote", provider: PROVIDER, token: NATIVE_TOKEN, amount: "0.1" }),
    /agent required/);
});

test("G12 old unused identical charge before challenge rejected, nonce/tx not consumed", async () => {
  const { verifier, txs, challenge } = setup();
  // Identical agent/provider/token/amount, but charged an hour before the
  // challenge was issued and never used: must not bind to the fresh nonce.
  txs.hash1 = chargeTx({ timestamp: challenge.issuedAt - 3600 });
  const r = await verifier.verifyProof(proof(challenge));
  assert.equal(r.ok, false);
  assert.equal(r.status, "proof_invalid");
  assert.match(r.reason, /sebelum tantangan diterbitkan/);
  assert.equal(verifier.bindings.size, 0);
  // Neither nonce nor txHash was consumed: a charge made after issue,
  // presented with the same nonce, still passes.
  txs.hash1 = chargeTx({ timestamp: challenge.issuedAt + 5 });
  assert.equal((await verifier.verifyProof(proof(challenge))).ok, true);
});

test("G13 clock-skew tolerance boundary: issuedAt-30s passes, issuedAt-31s rejected", async () => {
  assert.equal(ESCROW_CLOCK_SKEW_TOLERANCE_SECONDS, 30);
  const a = setup();
  a.txs.hash1 = chargeTx({ timestamp: a.challenge.issuedAt - ESCROW_CLOCK_SKEW_TOLERANCE_SECONDS });
  assert.equal((await a.verifier.verifyProof(proof(a.challenge))).ok, true);
  const b = setup();
  b.txs.hash1 = chargeTx({ timestamp: b.challenge.issuedAt - ESCROW_CLOCK_SKEW_TOLERANCE_SECONDS - 1 });
  const r = await b.verifier.verifyProof(proof(b.challenge));
  assert.equal(r.ok, false);
  assert.equal(r.status, "proof_invalid");
  // Tolerance is configurable: zero tolerance rejects even 1s early.
  const c = setup({ clockSkewSeconds: 0 });
  c.txs.hash1 = chargeTx({ timestamp: c.challenge.issuedAt - 1 });
  assert.equal((await c.verifier.verifyProof(proof(c.challenge))).ok, false);
  assert.throws(() => setup({ clockSkewSeconds: -1 }), /clockSkewSeconds/);
});

test("G14 locked decode shape: amountStroops + ledgerCloseTime, transfers optional/exact", async () => {
  // Canonical shape, no transfers: successful exact invoke is primary proof.
  const a = setup();
  a.txs.hash1 = {
    txHash: "hash1", status: "confirmed", ledgerCloseTime: now, network: "testnet",
    contractId: ESCROW_CONTRACT_ID, function: "charge",
    args: { agent: AGENT, provider: PROVIDER, token: NATIVE_TOKEN, amountStroops: "1000000" },
  };
  assert.equal((await a.verifier.verifyProof(proof(a.challenge))).ok, true);
  // amountStroops/amount disagreement, non-array transfers, and transfers
  // that do not match exactly (token/to/amount/from) are all rejected.
  for (const o of [
    { args: { amountStroops: "1000000", amount: "999999" } },
    { transfers: "yes" },
    { transfers: [{ token: OTHER_TOKEN, to: PROVIDER, amount: "1000000" }] },
    { transfers: [{ token: NATIVE_TOKEN, to: "GOTHER", amount: "1000000" }] },
    { transfers: [{ token: NATIVE_TOKEN, to: PROVIDER, amount: "999999" }] },
    { transfers: [{ token: NATIVE_TOKEN, to: PROVIDER, amount: "1000000", from: "COTHER" }] },
  ]) {
    const { verifier, txs, challenge } = setup();
    txs.hash1 = chargeTx(o);
    const r = await verifier.verifyProof(proof(challenge));
    assert.equal(r.ok, false, JSON.stringify(o));
    assert.equal(r.status, "proof_invalid", JSON.stringify(o));
  }
  // Exact transfer with from = escrow contract passes.
  const b = setup();
  b.txs.hash1 = chargeTx({
    transfers: [{ token: NATIVE_TOKEN, to: PROVIDER, amountStroops: "1000000", from: ESCROW_CONTRACT_ID }],
  });
  assert.equal((await b.verifier.verifyProof(proof(b.challenge))).ok, true);
});

test("G15 native token testnet id is expected config, overridable, not forced", async () => {
  assert.equal(
    ESCROW_NATIVE_TOKEN_CONTRACT_ID_TESTNET,
    "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC");
  // Default config: charge in that token is labelled XLM.
  const txs = {};
  const verifier = createEscrowVerifier({
    fetchTx: async h => txs[h] ?? null, clock,
  });
  const challenge = verifier.issueChallenge({
    resource: "/api/quote", agent: AGENT, provider: PROVIDER,
    token: ESCROW_NATIVE_TOKEN_CONTRACT_ID_TESTNET, amount: "0.1",
  });
  txs.hash1 = chargeTx({
    args: { token: ESCROW_NATIVE_TOKEN_CONTRACT_ID_TESTNET },
    transfers: [{ token: ESCROW_NATIVE_TOKEN_CONTRACT_ID_TESTNET, to: PROVIDER, amount: "1000000" }],
  });
  const r = await verifier.verifyProof(proof(challenge));
  assert.equal(r.ok, true);
  assert.equal(r.record.asset, "XLM");
});

test("G16 issueChallenge explicitly rejects zero/negative amount", () => {
  const { verifier } = setup();
  for (const amount of ["0", "0.0", "0.0000000", "-0.1", "-1", 0, -1]) {
    assert.throws(
      () => verifier.issueChallenge({
        resource: "/api/quote", agent: AGENT, provider: PROVIDER,
        token: NATIVE_TOKEN, amount,
      }),
      /amount must be positive/, String(amount));
  }
  // Smallest positive amount still issues.
  const c = verifier.issueChallenge({
    resource: "/api/quote", agent: AGENT, provider: PROVIDER,
    token: NATIVE_TOKEN, amount: "0.0000001",
  });
  assert.equal(c.amountStroops, "1");
});

test("G17 decoder must carry exact txHash and network; missing/empty rejected", async () => {
  for (const o of [
    { txHash: undefined }, { txHash: null }, { txHash: "" }, { txHash: "hash-lain" },
    { network: undefined }, { network: null }, { network: "" }, { network: "public" },
  ]) {
    const { verifier, txs, challenge } = setup();
    txs.hash1 = chargeTx(o);
    const r = await verifier.verifyProof(proof(challenge));
    assert.equal(r.ok, false, JSON.stringify(o));
    assert.equal(r.status, "proof_invalid", JSON.stringify(o));
    assert.equal(verifier.bindings.size, 0, JSON.stringify(o));
    // Nothing consumed: exact decoder output afterwards still passes.
    txs.hash1 = chargeTx();
    assert.equal((await verifier.verifyProof(proof(challenge))).ok, true, JSON.stringify(o));
  }
});

test("G18 fetchTx throwing is handled, consumes nothing, error not disguised", async () => {
  now = 1_700_000_000;
  const txs = { hash1: chargeTx() };
  let fail = true;
  const verifier = createEscrowVerifier({
    contractId: ESCROW_CONTRACT_ID, nativeTokenContractId: NATIVE_TOKEN,
    fetchTx: async h => {
      if (fail) throw new Error("RPC timeout");
      return txs[h] ?? null;
    },
    clock,
  });
  const challenge = verifier.issueChallenge({
    resource: "/api/quote", agent: AGENT, provider: PROVIDER,
    token: NATIVE_TOKEN, amount: "0.1",
  });
  const r = await verifier.verifyProof(proof(challenge));
  assert.equal(r.ok, false);
  assert.equal(r.status, "proof_invalid");
  assert.match(r.reason, /lookup transaksi gagal, bukti belum terverifikasi: RPC timeout/);
  assert.equal(verifier.bindings.size, 0);
  assert.equal(verifier.usedNonces.size, 0);
  assert.equal(verifier.usedTxHashes.size, 0);
  // Same nonce + txHash presented again after RPC recovers: accepted.
  fail = false;
  assert.equal((await verifier.verifyProof(proof(challenge))).ok, true);
});

test("G19 nonce collision with live/used nonce regenerates, never overwrites", async () => {
  now = 1_700_000_000;
  const txs = { hash1: chargeTx() };
  const sequence = ["opdup", "opdup", "opbaru1", "opdup", "opbaru1", "opbaru2"];
  const verifier = createEscrowVerifier({
    contractId: ESCROW_CONTRACT_ID, nativeTokenContractId: NATIVE_TOKEN,
    fetchTx: async h => txs[h] ?? null,
    clock,
    nonceGenerator: () => sequence.shift(),
  });
  const first = verifier.issueChallenge({
    resource: "/api/quote", agent: AGENT, provider: PROVIDER,
    token: NATIVE_TOKEN, amount: "0.1",
  });
  assert.equal(first.nonce, "opdup");
  // Generator repeats the live nonce: regenerated, first challenge intact.
  const second = verifier.issueChallenge({
    resource: "/api/other", agent: AGENT, provider: PROVIDER,
    token: NATIVE_TOKEN, amount: "0.2",
  });
  assert.equal(second.nonce, "opbaru1");
  assert.equal(verifier.challenges.get("opdup").resource, "/api/quote");
  assert.equal(verifier.challenges.get("opdup").amount, "0.1");
  // Consume first nonce, then generator offers used + live nonces again:
  // both skipped, fresh nonce issued, bindings/challenges untouched.
  assert.equal((await verifier.verifyProof(proof(first))).ok, true);
  const third = verifier.issueChallenge({
    resource: "/api/third", agent: AGENT, provider: PROVIDER,
    token: NATIVE_TOKEN, amount: "0.1",
  });
  assert.equal(third.nonce, "opbaru2");
  assert.equal(verifier.bindings.get("opdup"), "hash1");
  assert.equal(verifier.challenges.get("opbaru1").resource, "/api/other");
});
