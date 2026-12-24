import http from "node:http";
import crypto from "node:crypto";
import { ensureKeys, verifyPayment, balance } from "./stellar.js";

export const PRICE_XLM = 0.1;
const usedTx = new Set();
export const history = [];

export async function startServer(port = 4021) {
  const { provider } = await ensureKeys();
  const providerPub = provider.publicKey();
  const srv = http.createServer(async (req, res) => {
    const send = (code, body, type = "application/json") => { res.writeHead(code, { "content-type": type }); res.end(type === "application/json" ? JSON.stringify(body) : body); };
    if (req.url === "/") {
      const rows = history.map(h => `<tr><td>${h.time}</td><td>${h.amount} XLM</td><td><a href="https://stellar.expert/explorer/testnet/tx/${h.tx}">${h.tx.slice(0, 12)}…</a></td></tr>`).join("");
      return send(200, `<!doctype html><title>OrbitPay Agent</title><h1>OrbitPay Agent — pay-per-call API on Stellar testnet</h1>
<p>Provider: <code>${providerPub}</code> · Price: ${PRICE_XLM} XLM/call · Balance: ${await balance(providerPub)} XLM</p>
<table border=1 cellpadding=6><tr><th>Time</th><th>Paid</th><th>Tx</th></tr>${rows || "<tr><td colspan=3>No paid calls yet — run the agent</td></tr>"}</table>`, "text/html");
    }
    if (req.url === "/api/quote") {
      const txHash = req.headers["x-payment-tx"], memo = req.headers["x-payment-memo"];
      if (!txHash || !memo) return send(402, { error: "payment required", priceXlm: PRICE_XLM, payTo: providerPub, memo: "op" + crypto.randomBytes(6).toString("hex"), network: "stellar-testnet" });
      if (usedTx.has(txHash)) return send(402, { error: "payment already used" });
      const v = await verifyPayment(txHash, providerPub, PRICE_XLM, memo).catch(e => ({ ok: false, reason: e.message }));
      if (!v.ok) return send(402, { error: "invalid payment", reason: v.reason });
      usedTx.add(txHash);
      history.push({ time: new Date().toISOString(), amount: v.amount, tx: txHash });
      return send(200, { quote: "XLM/USD sample quote", price: 0.42, paidTx: txHash, explorer: `https://stellar.expert/explorer/testnet/tx/${txHash}` });
    }
    send(404, { error: "not found" });
  });
  await new Promise(r => srv.listen(port, r));
  console.log(`OrbitPay server http://localhost:${port} provider=${providerPub}`);
  return srv;
}
if (import.meta.url === `file://${process.argv[1]}`) startServer();
