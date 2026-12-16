// Attack test: fake Tejime events written by another program must never
// reach the chat, while real events still do.
//
//   (cd programs/escrow && cargo build-sbf)          # default (devnet allowlist) build
//   (cd tests/fake-emitter && cargo build-sbf)
//   solana-test-validator --reset \
//     --bpf-program $(jq -r .programId deploy.json) target/deploy/escrow.so \
//     --bpf-program DpxPujtGmCSvbRt5fRSNmtkrqSdWLRd9mSCrofY81jcf tests/fake-emitter/target/deploy/fake_emitter.so
//   node tests/bot-spoof.js
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction,
  sendAndConfirmTransaction, LAMPORTS_PER_SOL,
} from "@solana/web3.js";
import * as E from "../web/escrow-client.js";
import { makeConfig, pollChain } from "../bot/core.js";
import { memoryStore } from "../bot/stores.js";
import { CONFIG } from "../web/config.js";
import { consentedCreate } from "./consent-helper.js";

const RPC = process.env.RPC || "http://127.0.0.1:8899";
const PID = new PublicKey(CONFIG.programId);
const FAKE = new PublicKey(process.env.FAKE_ID || "DpxPujtGmCSvbRt5fRSNmtkrqSdWLRd9mSCrofY81jcf");
const FEE = new PublicKey(CONFIG.feeWallet);
const conn = new Connection(RPC, "confirmed");
const cfg = makeConfig({ BOT_TOKEN: "test", CLUSTER: "devnet", RPC_URL: RPC, WEB_URL: "https://tejime.io" });
const store = memoryStore();
const sent = [];
const api = { sendMessage: async (chatId, text) => { sent.push({ chatId, text }); return {}; } };

const send = (signers, ixs) => sendAndConfirmTransaction(conn, new Transaction().add(...ixs), signers, { commitment: "confirmed" });
const disc = (n) => createHash("sha256").update("event:" + n).digest().subarray(0, 8);
const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
const i64 = (v) => { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(v)); return b; };
const u16 = (v) => { const b = Buffer.alloc(2); b.writeUInt16LE(v); return b; };

// The attacker's transaction: their own program writes the bytes, Tejime is
// only listed as an account so the bot's address query returns it.
const fake = (payer, data) => send([payer], [new TransactionInstruction({
  programId: FAKE, keys: [{ pubkey: PID, isSigner: false, isWritable: false }], data,
})]);

// The bot only looks at finalized transactions, so poll until a target signature is finalized.
async function pollUntil(sig) {
  for (let i = 0; i < 60; i++) {
    const st = (await conn.getSignatureStatuses([sig])).value[0];
    if (st?.confirmationStatus === "finalized") break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  await pollChain(cfg, store, api);
}
let passed = 0;
const ok = (name) => { passed++; console.log("  ✓", name); };

// ---------------------------------------------------------------- setup
const buyer = Keypair.generate(), seller = Keypair.generate(), arb = Keypair.generate(), attacker = Keypair.generate();
for (const k of [buyer, seller, arb, attacker]) await conn.confirmTransaction(await conn.requestAirdrop(k.publicKey, 5 * LAMPORTS_PER_SOL), "confirmed");

const start = await fake(attacker, Buffer.from("start"));
await pollUntil(start);
await store.set("cursor", start); // the bot starts reading after this
for (const id of ["b", "s", "a"]) await store.set("un:" + id, id);
await store.set("vw:s", seller.publicKey.toBase58());

const params = {
  buyer: buyer.publicKey.toBase58(), expires: Math.floor(Date.now() / 1000) + 86400,
  nonce: "00112233aabbccdd", chatId: "-100", seller: seller.publicKey.toBase58(), arbitrator: arb.publicKey.toBase58(),
  arbFeeBps: 300, fallbackBps: 5000, windowDays: 14, token: "SOL", amount: "0.5", days: 7, terms: "logo",
  dealId: "424242",
};
const hash = E.termsHash(params);
await store.set("p:" + E.toHex(hash), { ...params, buyerId: "b", sellerId: "s", arbId: "a", sellerSig: "x", arbSig: "x", createdAt: Date.now() });
const dealAddr = E.dealPda(PID, buyer.publicKey, BigInt(params.dealId));
const AMOUNT = 500_000_000n;
const createdEvent = Buffer.concat([disc("DealCreated"), dealAddr.toBuffer(), buyer.publicKey.toBuffer(), seller.publicKey.toBuffer(),
  arb.publicKey.toBuffer(), E.WSOL_MINT.toBuffer(), u64(AMOUNT), u16(300), u16(5000), i64(Date.now() / 1000 + 7 * 86400 | 0), Buffer.from(hash)]);

// ---------------------------------------------------------------- attacks before funding
await pollUntil(await fake(attacker, createdEvent));
assert.equal(sent.length, 0, "fake DealCreated was announced: " + JSON.stringify(sent));
assert.ok(await store.get("p:" + E.toHex(hash)), "fake DealCreated consumed the pending deal");
ok("fake 'Funded' from another program is ignored");

// ---------------------------------------------------------------- real funding is still announced
const now = (await conn.getBlockTime(await conn.getSlot())) ?? Math.floor(Date.now() / 1000);
const { ixs } = consentedCreate(PID, {
  buyer: buyer.publicKey, seller: seller.publicKey, arbitrator: arb.publicKey, mint: E.WSOL_MINT,
  dealId: BigInt(params.dealId), amount: AMOUNT, deliveryPeriod: 7 * 86400, reviewPeriod: E.DEFAULT_REVIEW_PERIOD,
  arbitrationWindow: 14 * 86400, arbitratorFeeBps: 300, fallbackBuyerBps: 5000, termsHash: hash, consentExpires: params.expires,
}, seller, arb);
await send([buyer], E.wrapSolIxs(buyer.publicKey, AMOUNT));
await pollUntil(await send([buyer], ixs));
assert.equal(sent.length, 1);
assert.match(sent[0].text, /Funded/);
ok("real funding is announced");

// ---------------------------------------------------------------- attacks on a tracked deal
const settledEvent = Buffer.concat([disc("DealSettled"), dealAddr.toBuffer(), Buffer.from([0]), u64(0), u64(AMOUNT), u64(0), u64(0)]);
await pollUntil(await fake(attacker, settledEvent));
assert.equal(sent.length, 1, "fake settlement announced");
assert.ok(await store.get("d:" + dealAddr.toBase58()), "fake settlement deleted tracking");
ok("fake 'Released' is ignored and tracking is kept");

await pollUntil(await fake(attacker, Buffer.concat([disc("DealDelivered"), dealAddr.toBuffer(), i64(now + 3 * 86400)])));
assert.equal(sent.length, 1, "fake delivery announced");
ok("fake 'Delivered' is ignored");

// ---------------------------------------------------------------- real updates still arrive
await pollUntil(await send([seller], [E.markDeliveredIx(PID, seller.publicKey, dealAddr)]));
assert.equal(sent.length, 2);
assert.match(sent[1].text, /delivered/);
ok("real 'Delivered' is announced");

const d = E.verifyDealAccount(await conn.getAccountInfo(dealAddr), dealAddr, PID);
await pollUntil(await send([buyer], E.settleIxs(PID, FEE, "release", buyer.publicKey, dealAddr, d)));
assert.equal(sent.length, 3);
assert.match(sent[2].text, /Released/);
assert.equal(await store.get("d:" + dealAddr.toBase58()), null);
ok("real 'Released' is announced and tracking ends");

console.log(`\nbot-spoof: ${passed} passed`);
