// End-to-end test of the bot: simulated Telegram users drive the chat flow,
// a real deal on devnet drives the chain updates. Outgoing Telegram calls
// are captured instead of sent.
//   FUNDER=/path/devnet-keypair.json node tests/bot-e2e.js
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Buffer } from "buffer";
import { Connection, Keypair, SystemProgram, Transaction, sendAndConfirmTransaction, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import * as E from "../web/escrow-client.js";
import { createBot, makeConfig, pollChain, verifyWallet, recordConsent } from "../bot/core.js";
import { ed25519 } from "@noble/curves/ed25519";
import { memoryStore } from "../bot/stores.js";
import { CONFIG } from "../web/config.js";

const cfg = makeConfig({ BOT_TOKEN: "123456:TEST", WEB_URL: "https://tejime.io", CLUSTER: "devnet",
  RPC_URL: process.env.RPC || "https://api.devnet.solana.com" });
const conn = new Connection(cfg.rpcUrl, "confirmed");
const store = memoryStore();
const bot = createBot(cfg, store);
bot.botInfo = { id: 999, is_bot: true, first_name: "Tejime", username: "tejimebot", can_join_groups: true,
  can_read_all_group_messages: false, supports_inline_queries: false };

const sent = [];
bot.api.config.use(async (prev, method, payload) => {
  sent.push({ method, payload });
  const result = method === "sendMessage"
    ? { message_id: sent.length, date: 0, chat: { id: payload.chat_id, type: "group" }, text: payload.text }
    : true;
  return { ok: true, result };
});
const last = (method) => [...sent].reverse().find((s) => s.method === method)?.payload;
const texts = () => sent.filter((s) => s.method === "sendMessage").map((s) => s.payload.text);

const CHAT = { id: -100500, type: "group", title: "deal room" };
let uid = 1;
const user = (id, username) => ({ id, is_bot: false, first_name: username, username });
const msg = (from, text) => bot.handleUpdate({ update_id: uid++, message: {
  message_id: uid, date: 0, chat: CHAT, from, text,
  entities: text.startsWith("/") ? [{ type: "bot_command", offset: 0, length: text.split(" ")[0].length }] : [] } });
const press = (from, data) => bot.handleUpdate({ update_id: uid++, callback_query: {
  id: String(uid), from, chat_instance: "x", data, message: { message_id: 1, date: 0, chat: CHAT } } });

let passed = 0;
const step = async (name, fn) => { await fn(); passed++; console.log("  ✓", name); };

const funder = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.FUNDER))));
const [kBuyer, kSeller, kArb] = [Keypair.generate(), Keypair.generate(), Keypair.generate()];
const uBuyer = user(101, "buyer_t"), uSeller = user(102, "seller_t"), uArb = user(103, "arb_t"), uOther = user(104, "rando");
const send = (signers, ixs) => sendAndConfirmTransaction(conn, new Transaction().add(...ixs), signers, { commitment: "confirmed" });
const pollUntil = async (pred, tries = 24) => {
  for (let i = 0; i < tries; i++) { await pollChain(cfg, store, bot.api, conn); if (pred()) return; await new Promise((r) => setTimeout(r, 5000)); }
  throw new Error("timed out waiting for chat update; got: " + texts().slice(-2).join(" | "));
};

console.log("Bot end-to-end against", cfg.rpcUrl);

await step("help and wallet registration", async () => {
  await msg(uBuyer, "/start");
  assert.match(last("sendMessage").text, /Tejime/);
  for (const [u, k] of [[uBuyer, kBuyer], [uSeller, kSeller], [uArb, kArb]]) {
    await msg(u, "/wallet " + k.publicKey.toBase58());
    assert.match(last("sendMessage").text, /sign the check message/);
    const q = new URL(last("sendMessage").reply_markup.inline_keyboard[0][0].url).searchParams;
    const v = { nonce: q.get("n"), wallet: q.get("w"), userId: q.get("u"), expires: Number(q.get("x")) };
    await verifyWallet(store, v.nonce, ed25519.sign(new TextEncoder().encode(E.walletProofMessage(v)), k.secretKey.slice(0, 32)));
  }
  assert.equal(await store.get("vw:" + uSeller.id), kSeller.publicKey.toBase58());
  await msg(uOther, "/wallet not-a-wallet");
  assert.match(last("sendMessage").text, /not a valid/);
});

await step("bad /escrow input is rejected with a helpful message", async () => {
  await msg(uBuyer, "/escrow 5 USDC @seller_t 7");
  assert.match(last("sendMessage").text, /Usage/);
  await msg(uBuyer, "/escrow 5 USDC @nobody 7 @arb_t logo");
  assert.match(last("sendMessage").text, /needs to verify/);
  await msg(uBuyer, "/escrow 5 USDC @seller_t 7 @buyer_t logo");
  assert.match(last("sendMessage").text, /three different wallets/);
});

let params;
await step("buyer proposes a deal; terms and fee shown", async () => {
  await msg(uBuyer, "/escrow 0.05 SOL @seller_t 7 @arb_t arbfee=5 fallback=40 window=10 logo design 手締め");
  const p = last("sendMessage");
  assert.match(p.text, /Proposed deal/);
  assert.match(p.text, /0\.049625 SOL/); // 0.75% software fee
  assert.match(p.text, /fee 5%/);
  assert.match(p.text, /40% to buyer, 60% to seller/);
  assert.equal((await store.list("p:")).length, 1);
});

let sigs;
await step("seller and arbitrator sign the terms in their wallets; only then does the funding link appear", async () => {
  const [sUrl, aUrl] = last("sendMessage").reply_markup.inline_keyboard.map((r) => r[0].url);
  assert.ok(sUrl.startsWith("https://tejime.io/?a=consent&r=s&p=") && aUrl.startsWith("https://tejime.io/?a=consent&r=a&p="));
  params = JSON.parse(Buffer.from(new URL(sUrl).searchParams.get("p"), "base64url").toString());
  assert.equal(params.seller, kSeller.publicKey.toBase58());
  assert.equal(params.arbFeeBps, 500);
  assert.equal(params.terms, "logo design 手締め");
  const hash = E.toHex(E.termsHash(params));
  const digest = E.consentDigest(E.consentTermsFor(cfg.programId, params, cfg.tokens));
  const sign = (kp, role) => ed25519.sign(new TextEncoder().encode(E.consentMessage(role, digest, params.expires)), kp.secretKey.slice(0, 32));
  await assert.rejects(recordConsent(cfg, store, bot.api, hash, "s", sign(kArb, "seller")), /isn't from the seller/);
  await recordConsent(cfg, store, bot.api, hash, "s", sign(kSeller, "seller"));
  assert.ok(!JSON.stringify(last("sendMessage")).includes("a=create"));
  await recordConsent(cfg, store, bot.api, hash, "a", sign(kArb, "arbitrator"));
  const url = last("sendMessage").reply_markup.inline_keyboard[0][0].url;
  assert.ok(url.startsWith("https://tejime.io/?a=create&p="));
  const q = new URL(url).searchParams;
  sigs = { s: Buffer.from(q.get("s"), "base64url"), g: Buffer.from(q.get("g"), "base64url") };
});

await pollChain(cfg, store, bot.api, conn); // first run sets the starting point

let deal;
await step("buyer funds on devnet → chat gets '💳 Funded'", async () => {
  await send([funder], [
    SystemProgram.transfer({ fromPubkey: funder.publicKey, toPubkey: kBuyer.publicKey, lamports: 0.2 * LAMPORTS_PER_SOL }),
    SystemProgram.transfer({ fromPubkey: funder.publicKey, toPubkey: kSeller.publicKey, lamports: 0.02 * LAMPORTS_PER_SOL }),
  ]);
  const terms = E.consentTermsFor(cfg.programId, params, cfg.tokens);
  const r = E.createDealIx(cfg.programId, {
    buyer: kBuyer.publicKey, seller: new PublicKey(params.seller), arbitrator: new PublicKey(params.arbitrator),
    mint: E.WSOL_MINT, dealId: BigInt(params.dealId), amount: terms.amount, deliveryPeriod: terms.deliveryPeriod,
    reviewPeriod: terms.reviewPeriod, arbitrationWindow: terms.arbitrationWindow,
    arbitratorFeeBps: params.arbFeeBps, fallbackBuyerBps: params.fallbackBps, termsHash: terms.termsHash, consentExpires: params.expires });
  deal = r.deal;
  const consent = E.consentIxs(E.consentDigest(terms), params.expires,
    { seller: params.seller, sellerSig: sigs.s, arbitrator: params.arbitrator, arbitratorSig: sigs.g });
  await send([kBuyer], E.wrapSolIxs(kBuyer.publicKey, terms.amount));
  await send([kBuyer], [...consent, r.ix]);
  await pollUntil(() => texts().some((x) => x.includes("Funded")));
  assert.equal((await store.list("p:")).length, 0);
  assert.ok(await store.get("d:" + deal.toBase58()));
});

await step("seller marks delivered → chat gets '📦 delivered'", async () => {
  await send([kSeller], [E.markDeliveredIx(cfg.programId, kSeller.publicKey, deal)]);
  await pollUntil(() => texts().some((x) => x.includes("marked the deal <b>delivered</b>")));
});

await step("seller proposes a split → chat tells the buyer", async () => {
  await send([kSeller], [E.proposeSplitIx(cfg.programId, kSeller.publicKey, deal, 2000)]);
  await pollUntil(() => texts().some((x) => x.includes("proposes a split: buyer 20%")));
});

await step("buyer releases → chat gets '✅ Released' with amounts", async () => {
  const d = E.verifyDealAccount(await conn.getAccountInfo(deal), deal, cfg.programId);
  await send([kBuyer], E.settleIxs(cfg.programId, new PublicKey(CONFIG.feeWallet), "release", kBuyer.publicKey, deal, d));
  await pollUntil(() => texts().some((x) => x.includes("Released")));
  const t = texts().find((x) => x.includes("Released"));
  assert.match(t, /seller 0\.049625 SOL/);
  assert.match(t, /software fee 0\.000375 SOL/);
  assert.equal(await store.get("d:" + deal.toBase58()), null);
});

await step("/deal on a closed deal says it's settled", async () => {
  await msg(uBuyer, "/deal " + deal.toBase58());
  assert.match(last("sendMessage").text, /No open deal/);
});

async function tokenNow() { return conn.getBlockTime(await conn.getSlot()); }
console.log(`\n${passed} bot tests passed`);
