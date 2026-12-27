import test from "node:test";
import assert from "node:assert/strict";
import { PaymentMiddleware, startServer } from "../src/server.js";
import { EscrowChargeVerifier, ESCROW_NATIVE_TOKEN_CONTRACT_ID_TESTNET as TOKEN } from "../src/escrow.js";

const AGENT = "GAGENT", PROVIDER = "GPROVIDER";
const OTHER_TOKEN = "COTHERTOKENCONTRACT";
let now = 1_800_000_000;
const clock = () => now;

function setup(token = TOKEN) {
  const txs = new Map();
  const escrowVerifier = new EscrowChargeVerifier({
    fetchTx: async (h) => txs.get(h) ?? null, clock,
  });
  const mw = new PaymentMiddleware({
    payTo: PROVIDER, escrowVerifier, escrowToken: token, clock,
  });
  const charge = (hash, at = now + 10) => txs.set(hash, {
    txHash: hash, network: "testnet", status: "confirmed", timestamp: at,
    invocations: [{
      contractId: escrowVerifier.contractId, function: "charge",
      args: { agent: AGENT, provider: PROVIDER, token, amountStroops: "1000000" },
    }],
  });
  return { mw, escrowVerifier, charge };
}

test("W1 escrow challenge needs payer at 402 time, carries contract terms", () => {
  const { mw } = setup();
  assert.throws(() => mw.issueChallenge({ resource: "/api/quote" }), /payer\/agent required/);
  const c = mw.issueChallenge({ resource: "/api/quote", payer: AGENT });
  assert.equal(c.amount, "0.1");
  assert.equal(c.memo, c.nonce);
  assert.equal(c.token, TOKEN);
  assert.ok(c.escrowContractId);
});

test("W2 middleware accepts escrow proof once, replay rejected", async () => {
  const { mw, charge } = setup();
  const c = mw.issueChallenge({ resource: "/api/quote", payer: AGENT });
  charge("hash1");
  const v = await mw.verifyProof({ txHash: "hash1", memo: c.memo, payer: AGENT, resource: "/api/quote" });
  assert.equal(v.ok, true);
  const again = await mw.verifyProof({ txHash: "hash1", memo: c.memo, payer: AGENT, resource: "/api/quote" });
  assert.equal(again.ok, false);
  assert.equal(again.status, "replay");
});

test("W3 payer mismatch rejected without consuming proof", async () => {
  const { mw, charge } = setup();
  const c = mw.issueChallenge({ resource: "/api/quote", payer: AGENT });
  charge("hash2");
  const bad = await mw.verifyProof({ txHash: "hash2", memo: c.memo, payer: "GOTHER", resource: "/api/quote" });
  assert.equal(bad.ok, false);
  const good = await mw.verifyProof({ txHash: "hash2", memo: c.memo, payer: AGENT, resource: "/api/quote" });
  assert.equal(good.ok, true);
});

test("W4 HTTP escrow flow: 402 without payer, challenge with payer, paid retry 200", async () => {
  const { escrowVerifier, charge } = setup();
  const srv = await startServer(0, {
    providerPub: PROVIDER, escrowVerifier, escrowToken: TOKEN, clock,
    balanceFn: async () => "0",
  });
  try {
    const base = `http://localhost:${srv.address().port}/api/quote`;
    const noPayer = await fetch(base);
    assert.equal(noPayer.status, 402);
    assert.match((await noPayer.json()).reason, /payer\/agent required/);

    const first = await fetch(base, { headers: { "x-payment-payer": AGENT } });
    assert.equal(first.status, 402);
    const challenge = await first.json();
    charge("hash3");
    const retry = await fetch(base, {
      headers: {
        "x-payment-payer": AGENT,
        "x-payment-tx": "hash3",
        "x-payment-memo": challenge.memo,
      },
    });
    assert.equal(retry.status, 200);
  } finally {
    srv.close();
  }
});

test("W5 escrow retry without payer rejected, proof not consumed", async () => {
  const { mw, charge } = setup();
  const c = mw.issueChallenge({ resource: "/api/quote", payer: AGENT });
  charge("hash5");
  const noPayer = await mw.verifyProof({ txHash: "hash5", memo: c.memo, resource: "/api/quote" });
  assert.equal(noPayer.ok, false);
  assert.equal(noPayer.status, "proof_invalid");
  assert.match(noPayer.reason, /pembayar wajib/);
  const emptyPayer = await mw.verifyProof({ txHash: "hash5", memo: c.memo, payer: "", resource: "/api/quote" });
  assert.equal(emptyPayer.ok, false);
  const good = await mw.verifyProof({ txHash: "hash5", memo: c.memo, payer: AGENT, resource: "/api/quote" });
  assert.equal(good.ok, true);
});

test("W6 challenge asset follows escrowToken, XLM only for native token", () => {
  const native = setup().mw.issueChallenge({ resource: "/api/quote", payer: AGENT });
  assert.equal(native.asset, "XLM");
  assert.equal(native.token, TOKEN);
  const other = setup(OTHER_TOKEN).mw.issueChallenge({ resource: "/api/quote", payer: AGENT });
  assert.equal(other.asset, OTHER_TOKEN);
  assert.equal(other.token, OTHER_TOKEN);
});

test("W7 expired proof without payer gets clean 402, handler does not throw", async () => {
  const fakeEscrowVerifier = {
    nativeTokenContractId: TOKEN,
    challenges: new Map(),
    issueChallenge({ agent, payer }) {
      const who = agent ?? payer;
      if (!who) throw new Error("payer/agent required for escrow challenge");
      if (who === "GTHROW") throw new Error("simulated fresh-challenge failure");
      return {
        amount: "0.1", amountStroops: "1000000", memo: "opfresh", nonce: "opfresh",
        resource: "/api/quote", expiresAt: now + 300, network: "testnet",
        contractId: "CESCROW", function: "charge", token: TOKEN,
      };
    },
    verifyProof: async () => ({ ok: false, status: "expired", reason: "waktu transaksi lewat expiry + tenggang" }),
  };
  const srv = await startServer(0, {
    providerPub: PROVIDER, escrowVerifier: fakeEscrowVerifier, escrowToken: TOKEN, clock,
    balanceFn: async () => "0",
  });
  try {
    const base = `http://localhost:${srv.address().port}/api/quote`;
    const noPayer = await fetch(base, {
      headers: { "x-payment-tx": "hash7", "x-payment-memo": "opold" },
    });
    assert.equal(noPayer.status, 402);
    const body = await noPayer.json();
    // Payer-less escrow retry is rejected up front (W5), so no fresh
    // challenge is attempted and nothing throws out of the handler.
    assert.equal(body.category, "proof_invalid");
    assert.match(body.reason, /pembayar wajib/);
    assert.equal(body.memo, undefined);

    const withPayer = await fetch(base, {
      headers: { "x-payment-tx": "hash7", "x-payment-memo": "opold", "x-payment-payer": AGENT },
    });
    assert.equal(withPayer.status, 402);
    const expiredBody = await withPayer.json();
    assert.equal(expiredBody.category, "expired");
    assert.equal(expiredBody.memo, "opfresh");

    // If issuing the fresh challenge itself fails, the guard turns it
    // into a clean 402 carrying freshChallengeError, not a handler crash.
    const throwing = await fetch(base, {
      headers: { "x-payment-tx": "hash7", "x-payment-memo": "opold", "x-payment-payer": "GTHROW" },
    });
    assert.equal(throwing.status, 402);
    const throwingBody = await throwing.json();
    assert.equal(throwingBody.category, "expired");
    assert.match(throwingBody.freshChallengeError, /simulated fresh-challenge failure/);
    assert.equal(throwingBody.memo, undefined);
  } finally {
    srv.close();
  }
});

test("W8 both verifiers without paymentMode is an explicit error", () => {
  const { escrowVerifier } = setup();
  const verifier = { getTx: async () => null };
  assert.throws(
    () => new PaymentMiddleware({ payTo: PROVIDER, verifier, escrowVerifier, escrowToken: TOKEN, clock }),
    /paymentMode required/,
  );
  assert.throws(
    () => new PaymentMiddleware({ payTo: PROVIDER, verifier, paymentMode: "escrow", clock }),
    /escrowVerifier required/,
  );
  assert.throws(
    () => new PaymentMiddleware({ payTo: PROVIDER, escrowVerifier, escrowToken: TOKEN, paymentMode: "horizon", clock }),
    /verifier with getTx\(\) required/,
  );
});

test("W9 explicit paymentMode picks the active path when both are present", async () => {
  const { escrowVerifier, charge } = setup();
  const horizonTxs = new Map();
  const verifier = { getTx: async (h) => horizonTxs.get(h) ?? null };

  const horizonMw = new PaymentMiddleware({
    payTo: PROVIDER, verifier, escrowVerifier, escrowToken: TOKEN, paymentMode: "horizon", clock,
  });
  const hc = horizonMw.issueChallenge({ resource: "/api/quote" }); // no payer needed on Horizon path
  assert.equal(hc.paymentMode, "horizon");
  assert.equal(hc.asset, "XLM");
  assert.equal(hc.token, undefined);
  horizonTxs.set("hash9h", {
    txHash: "hash9h", amount: "0.1", asset: "XLM", payTo: PROVIDER, memo: hc.memo,
    payer: AGENT, network: "testnet", status: "confirmed", timestamp: now + 10,
  });
  assert.equal((await horizonMw.verifyProof({ txHash: "hash9h", memo: hc.memo, payer: AGENT, resource: "/api/quote" })).ok, true);

  const escrowMw = new PaymentMiddleware({
    payTo: PROVIDER, verifier, escrowVerifier, escrowToken: TOKEN, paymentMode: "escrow", clock,
  });
  const ec = escrowMw.issueChallenge({ resource: "/api/quote", payer: AGENT });
  assert.equal(ec.paymentMode, "escrow");
  assert.equal(ec.token, TOKEN);
  charge("hash9e");
  assert.equal((await escrowMw.verifyProof({ txHash: "hash9e", memo: ec.memo, payer: AGENT, resource: "/api/quote" })).ok, true);
});
