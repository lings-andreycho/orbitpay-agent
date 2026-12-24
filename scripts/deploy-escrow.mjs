// Deploy OrbitPay escrow contract to Stellar testnet and smoke-test it.
// Usage: STELLAR_SECRET=S... node scripts/deploy-escrow.mjs [path-to-wasm]
// The secret must be a funded testnet account (Friendbot). Never commit it.
import fs from 'node:fs';
import crypto from 'node:crypto';
import {
  Asset, Keypair, Networks, Operation, TransactionBuilder,
  Address, nativeToScVal, scValToNative, rpc,
} from '@stellar/stellar-sdk';

const RPC_URL = process.env.STELLAR_RPC_URL || 'https://soroban-testnet.stellar.org';
const WASM_PATH = process.argv[2] || 'contracts/target/wasm32v1-none/release/orbitpay_escrow.wasm';
if (!process.env.STELLAR_SECRET) { console.error('STELLAR_SECRET env required'); process.exit(1); }

const keypair = Keypair.fromSecret(process.env.STELLAR_SECRET);
const server = new rpc.Server(RPC_URL);

async function submit(op, label) {
  const account = await server.getAccount(keypair.publicKey());
  const tx = new TransactionBuilder(account, { fee: '100000', networkPassphrase: Networks.TESTNET })
    .addOperation(op).setTimeout(120).build();
  const prepared = await server.prepareTransaction(tx);
  prepared.sign(keypair);
  const sent = await server.sendTransaction(prepared);
  if (sent.status === 'ERROR') throw new Error(`${label}: send failed ${JSON.stringify(sent.errorResult)}`);
  for (let i = 0; i < 60; i++) {
    const got = await server.getTransaction(sent.hash);
    if (got.status === 'SUCCESS') { console.log(`${label}: tx ${sent.hash}`); return { hash: sent.hash, returnValue: got.returnValue }; }
    if (got.status === 'FAILED') throw new Error(`${label}: tx failed ${sent.hash}`);
    await new Promise(r => setTimeout(r, 2000));
  }
  throw new Error(`${label}: timeout waiting for ${sent.hash}`);
}

const wasm = fs.readFileSync(WASM_PATH);
const upload = await submit(Operation.uploadContractWasm({ wasm }), 'upload');
const wasmHash = Buffer.from(scValToNative(upload.returnValue));

const create = await submit(Operation.createCustomContract({
  address: new Address(keypair.publicKey()),
  wasmHash,
  salt: crypto.randomBytes(32),
}), 'create');
const contractId = Address.fromScVal(create.returnValue).toString();
console.log(`contractId: ${contractId}`);

const nativeSac = Asset.native().contractId(Networks.TESTNET);
const me = new Address(keypair.publicKey());
const invoke = (fn, args) => Operation.invokeContractFunction({ contract: contractId, function: fn, args });

// deposit 1 XLM, charge 0.1 XLM (one API call), check remaining balance = 0.9 XLM
await submit(invoke('deposit', [me.toScVal(), new Address(nativeSac).toScVal(), nativeToScVal(10_000_000n, { type: 'i128' })]), 'deposit');
const charge = await submit(invoke('charge', [me.toScVal(), me.toScVal(), new Address(nativeSac).toScVal(), nativeToScVal(1_000_000n, { type: 'i128' })]), 'charge');
const bal = await submit(invoke('balance', [me.toScVal(), new Address(nativeSac).toScVal()]), 'balance');
console.log(`escrow balance after charge (stroops): ${scValToNative(bal.returnValue)}`);
console.log(JSON.stringify({ contractId, uploadTx: upload.hash, createTx: create.hash, chargeTx: charge.hash, deployer: keypair.publicKey(), nativeSac }, null, 2));
