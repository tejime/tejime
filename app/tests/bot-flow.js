// Telegram flow against a local validator: wallet proof, agreement by seller
// and arbitrator, buyer-bound funding links, expiry and tampering.
//   solana-test-validator --reset --bpf-program $(jq -r .programId deploy.json) target/deploy/escrow.so
//   node tests/bot-flow.js
import assert from "node:assert/strict";
import { Buffer } from "buffer";
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519";
import * as E from "../web/escrow-client.js";
import { createBot, makeConfig, pollChain, verifyWallet, recordConsent } from "../bot/core.js";
import { memoryStore } from "../bot/stores.js";
import { sendAndConfirmTransaction, Transaction } from "@solana/web3.js";

const RPC = process.env.RPC || "http://127.0.0.1:8899";
const PID = new PublicKey(CONFIG.programId);
const cfg = makeConfig({ BOT_TOKEN: "123456:TEST", WEB_URL: "https://tejime.io", CLUSTER: "devnet", RPC_URL: RPC });
const conn = new Connection(RPC, "confirmed");
const store = memoryStore();
const bot = createBot(cfg, store);
bot.botInfo = { id: 999, is_bot: true, first_name: "Tejime", username: "tejimebot", can_join_groups: true,
  can_read_all_group_messages: false, supports_inline_queries: false };
const sent = [];
bot.api.config.use(async (prev, method, payload) => {
  sent.push({ method, payload });
  return { ok: true, result: method === "sendMessage" ? { message_id: sent.length, date: 0, chat: { id: payload.chat_id, type: "group" }, text: payload.text } : true };
});
const last = (m) => [...sent].reverse().find((s) => s.method === m)?.payload;
const CHAT = { id: -100500, type: "group", title: "deal room" };
let uid = 1;
const user = (id, username) => ({ id, is_bot: false, first_name: username, username });
const msg = (from, text) => bot.handleUpdate({ update_id: uid++, message: { message_id: uid, date: 0, chat: CHAT, from, text,
  entities: text.startsWith("/") ? [{ type: "bot_command", offset: 0, length: text.split(" ")[0].length }] : [] } });
const press = (from, data) => bot.handleUpdate({ update_id: uid++, callback_query: { id: String(uid), from, chat_instance: "x", data,
  message: { message_id: 1, date: 0, chat: CHAT } } });
const send = (signers, ixs) => sendAndConfirmTransaction(conn, new Transaction().add(...ixs), signers, { commitment: "confirmed" });
let passed = 0;
const step = async (name, fn) => { await fn(); passed++; console.log("  ✓", name); };

// What the page does: read the proof link, sign the exact message, send it.
const signFrom = (kp, url) => {
  const q = new URL(url).searchParams;
  const v = { nonce: q.get("n"), wallet: q.get("w"), userId: q.get("u"), expires: Number(q.get("x")) };
  return { nonce: v.nonce, sig: ed25519.sign(new TextEncoder().encode(E.walletProofMessage(v)), kp.secretKey.slice(0, 32)) };
};
const proofLink = () => last("sendMessage").reply_markup.inline_keyboard[0][0].url;
async function verify(u, kp) {
  await msg(u, "/wallet " + kp.publicKey.toBase58());
  const { nonce, sig } = signFrom(kp, proofLink());
  return verifyWallet(store, nonce, sig);
}

const [kBuyer, kSeller, kArb, kThief] = [0, 0, 0, 0].map(() => Keypair.generate());
for (const k of [kBuyer, kThief]) await conn.confirmTransaction(await conn.requestAirdrop(k.publicKey, 5 * LAMPORTS_PER_SOL), "confirmed");
const uBuyer = user(101, "buyer_t"), uSeller = user(102, "seller_t"), uArb = user(103, "arb_t"), uThief = user(104, "thief_t");

await step("unverified buyer can't propose", async () => {
  await msg(uBuyer, "/escrow 0.5 SOL @seller_t 7 @arb_t logo");
  assert.match(last("sendMessage").text, /Verify your wallet first/);
});

await step("wallet proof: wrong key, reuse and expiry are refused", async () => {
  await msg(uBuyer, "/wallet " + kBuyer.publicKey.toBase58());
  const url = proofLink();
  assert.match(url, /^https:\/\/tejime\.io\/\?a=verify&n=[0-9a-f]{32}&w=/);
  const forged = signFrom(kThief, url); // thief signs a proof for the buyer's wallet
  await assert.rejects(verifyWallet(store, forged.nonce, forged.sig), /doesn't match/);
  const good = signFrom(kBuyer, url);
  await verifyWallet(store, good.nonce, good.sig);
  assert.equal(await store.get("vw:101"), kBuyer.publicKey.toBase58());
  await assert.rejects(verifyWallet(store, good.nonce, good.sig), /expired or was already used/);
  await msg(uBuyer, "/wallet " + kBuyer.publicKey.toBase58());
  const late = signFrom(kBuyer, proofLink());
  await assert.rejects(verifyWallet(store, late.nonce, late.sig, Math.floor(Date.now() / 1000) + 3600), /expired/);
});

await step("proving a wallet moves it off any earlier account", async () => {
  await store.set("vw:104", kBuyer.publicKey.toBase58()); await store.set("vwo:" + kBuyer.publicKey.toBase58(), "104");
  await verify(uBuyer, kBuyer);
  assert.equal(await store.get("vwo:" + kBuyer.publicKey.toBase58()), "101");
  assert.equal(await store.get("vw:104"), null);
  await verify(uSeller, kSeller); await verify(uArb, kArb); await verify(uThief, kThief);
});

let hash, params, sigs;
await step("proposal shows full addresses and sign links; only the real seller and arbitrator can sign", async () => {
  await msg(uBuyer, "/escrow 0.5 SOL @seller_t 7 @arb_t logo design");
  const p = last("sendMessage");
  for (const k of [kBuyer, kSeller, kArb]) assert.ok(p.text.includes(k.publicKey.toBase58()), "missing full address");
  const [sUrl, aUrl] = p.reply_markup.inline_keyboard.map((r) => r[0].url);
  assert.match(sUrl, /\?a=consent&r=s&p=/); assert.match(aUrl, /\?a=consent&r=a&p=/);
  params = JSON.parse(Buffer.from(new URL(sUrl).searchParams.get("p"), "base64url").toString());
  hash = E.toHex(E.termsHash(params));
  // What the page does: rebuild the digest from the link and sign the exact message.
  const digest = E.consentDigest(E.consentTermsFor(cfg.programId, params, cfg.tokens));
  const sign = (kp, role) => ed25519.sign(new TextEncoder().encode(E.consentMessage(role, digest, params.expires)), kp.secretKey.slice(0, 32));
  await assert.rejects(recordConsent(cfg, store, bot.api, hash, "s", sign(kThief, "seller")), /isn't from the seller/);
  await assert.rejects(recordConsent(cfg, store, bot.api, hash, "s", sign(kSeller, "arbitrator")), /isn't from the seller/);
  await assert.rejects(recordConsent(cfg, store, bot.api, hash, "a", sign(kSeller, "seller")), /isn't from the arbitrator/);
  const before = sent.length;
  assert.deepEqual(await recordConsent(cfg, store, bot.api, hash, "s", sign(kSeller, "seller")), { done: false });
  assert.match(last("sendMessage").text, /signed the deal terms/);
  assert.ok(!sent.slice(before).some((x) => JSON.stringify(x.payload).includes("a=create")), "funding link shown before the arbitrator signed");
  assert.deepEqual(await recordConsent(cfg, store, bot.api, hash, "a", sign(kArb, "arbitrator")), { done: true });
  const q = new URL(last("sendMessage").reply_markup.inline_keyboard[0][0].url).searchParams;
  sigs = { s: Buffer.from(q.get("s"), "base64url"), g: Buffer.from(q.get("g"), "base64url") };
  assert.deepEqual(JSON.parse(Buffer.from(q.get("p"), "base64url").toString()), params);
  await assert.rejects(recordConsent(cfg, store, bot.api, hash, "a", sign(kArb, "arbitrator"), params.expires + 1), /expired/);
});

await step("funding link is bound to the buyer and passes strict checks; tampering fails", async () => {
  assert.equal(params.buyer, kBuyer.publicKey.toBase58());
  assert.ok(params.expires > Date.now() / 1000);
  E.checkDealParams(params, cfg.tokens);
  assert.throws(() => E.checkDealParams({ ...params, arbFeeBps: 65536 + 300 }, cfg.tokens));
  assert.throws(() => E.checkDealParams({ ...params, extra: 1 }, cfg.tokens));
  assert.throws(() => E.checkDealParams({ ...params, amount: "0" }, cfg.tokens));
});

// A harmless transfer that lists the program, so the bot has a starting point.
import { SystemProgram } from "@solana/web3.js";
import { CONFIG } from "../web/config.js";
const marker = SystemProgram.transfer({ fromPubkey: kBuyer.publicKey, toPubkey: kBuyer.publicKey, lamports: 1 });
marker.keys.push({ pubkey: PID, isSigner: false, isWritable: false });
const startSig = await send([kBuyer], [marker]);
async function pollAfter(sig) {
  for (let i = 0; i < 60; i++) {
    if ((await conn.getSignatureStatuses([sig])).value[0]?.confirmationStatus === "finalized") break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  await pollChain(cfg, store, bot.api, conn);
}
// What the funding page does, using the signatures from the bot's funding link.
const fundTx = async (kp) => {
  const terms = E.consentTermsFor(cfg.programId, params, cfg.tokens);
  const { ix } = E.createDealIx(PID, { buyer: kp.publicKey, seller: kSeller.publicKey, arbitrator: kArb.publicKey, mint: E.WSOL_MINT,
    dealId: BigInt(params.dealId), amount: terms.amount, deliveryPeriod: terms.deliveryPeriod, reviewPeriod: terms.reviewPeriod,
    arbitrationWindow: terms.arbitrationWindow, arbitratorFeeBps: params.arbFeeBps, fallbackBuyerBps: params.fallbackBps,
    termsHash: terms.termsHash, consentExpires: params.expires });
  const consent = E.consentIxs(E.consentDigest(terms), params.expires,
    { seller: params.seller, sellerSig: sigs.s, arbitrator: params.arbitrator, arbitratorSig: sigs.g });
  await send([kp], E.wrapSolIxs(kp.publicKey, terms.amount));
  return send([kp], [...consent, ix]);
};

await step("someone else can't fund the agreed terms: the program refuses (the consent names the buyer)", async () => {
  await store.set("cursor", startSig);
  let err;
  try { await fundTx(kThief); } catch (e) { err = e; }
  assert.ok(err && /ConsentMissing|0x1787/.test((err.logs || []).join("\n") + err.message), "thief funding was not refused: " + err?.message);
});

await step("the real buyer's funding, with both signed consents, is announced", async () => {
  await pollAfter(await fundTx(kBuyer));
  assert.match(last("sendMessage").text, /Funded/);
});

console.log(`\nbot-flow: ${passed} passed`);
