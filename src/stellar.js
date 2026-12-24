import { Keypair, Horizon, TransactionBuilder, Networks, Operation, Asset, Memo, BASE_FEE } from "@stellar/stellar-sdk";
import fs from "node:fs";

export const HORIZON = "https://horizon-testnet.stellar.org";
export const server = new Horizon.Server(HORIZON);
const ENV_FILE = new URL("../.env.local", import.meta.url);

export function loadKeys() {
  if (!fs.existsSync(ENV_FILE)) return null;
  const env = Object.fromEntries(fs.readFileSync(ENV_FILE, "utf8").split("\n").filter(Boolean).map(l => l.split("=")));
  return { provider: Keypair.fromSecret(env.PROVIDER_SECRET), agent: Keypair.fromSecret(env.AGENT_SECRET) };
}

async function friendbot(pub) {
  const r = await fetch(`https://friendbot.stellar.org/?addr=${encodeURIComponent(pub)}`);
  if (!r.ok) throw new Error(`friendbot ${r.status}`);
}

export async function ensureKeys() {
  let keys = loadKeys();
  if (keys) return keys;
  const provider = Keypair.random(), agent = Keypair.random();
  await friendbot(provider.publicKey());
  await friendbot(agent.publicKey());
  fs.writeFileSync(ENV_FILE, `PROVIDER_SECRET=${provider.secret()}\nAGENT_SECRET=${agent.secret()}\n`, { mode: 0o600 });
  console.log("Testnet accounts created + funded by Friendbot (keys in .env.local, gitignored)");
  return { provider, agent };
}

export async function payForCall(agent, providerPub, amountXlm, memo) {
  const account = await server.loadAccount(agent.publicKey());
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.payment({ destination: providerPub, asset: Asset.native(), amount: String(amountXlm) }))
    .addMemo(Memo.text(memo))
    .setTimeout(60).build();
  tx.sign(agent);
  const res = await server.submitTransaction(tx);
  return res.hash;
}

export async function verifyPayment(txHash, providerPub, minAmount, memo) {
  const tx = await server.transactions().transaction(txHash).call();
  if (tx.memo !== memo) return { ok: false, reason: "memo mismatch" };
  const ops = await server.operations().forTransaction(txHash).call();
  const pay = ops.records.find(o => o.type === "payment" && o.to === providerPub && o.asset_type === "native" && parseFloat(o.amount) >= minAmount);
  return pay ? { ok: true, amount: pay.amount, from: pay.from } : { ok: false, reason: "no matching payment op" };
}

export async function balance(pub) {
  const a = await server.loadAccount(pub);
  return a.balances.find(b => b.asset_type === "native")?.balance;
}
