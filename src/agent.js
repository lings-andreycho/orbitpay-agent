import { ensureKeys, payForCall } from "./stellar.js";

// AI-agent client: call -> 402 challenge -> pay on Stellar testnet -> retry. No human in the loop.
export async function runAgent(base = "http://localhost:4021") {
  const { agent } = await ensureKeys();
  let r = await fetch(`${base}/api/quote`);
  console.log("1) unpaid call ->", r.status);
  const challenge = await r.json();
  console.log("2) challenge:", challenge);
  const tx = await payForCall(agent, challenge.payTo, challenge.priceXlm, challenge.memo);
  console.log("3) paid on testnet, tx:", tx);
  console.log("   explorer: https://stellar.expert/explorer/testnet/tx/" + tx);
  r = await fetch(`${base}/api/quote`, { headers: { "x-payment-tx": tx, "x-payment-memo": challenge.memo } });
  console.log("4) paid call ->", r.status, await r.json());
  return tx;
}
if (import.meta.url === `file://${process.argv[1]}`) runAgent();
