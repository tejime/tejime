// Concurrent consent submissions: seller and arbitrator signing at the same
// moment, and the same person double-tapping. Uses a store that yields between
// every read and write, like a real network store, so interleavings happen.
//   node tests/bot-consent-race.js
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519";
import * as E from "../web/escrow-client.js";
import { makeConfig, recordConsent } from "../bot/core.js";
import { memoryStore } from "../bot/stores.js";

const cfg = makeConfig({ BOT_TOKEN: "123456:TEST", WEB_URL: "https://tejime.io" });
const slowStore = () => {
  const s = memoryStore(), tick = () => new Promise((r) => setTimeout(r, Math.random() * 5));
  return { get: async (k) => { await tick(); const v = await s.get(k); await tick(); return v; },
    set: async (k, v) => { await tick(); await s.set(k, v); },
    create: async (k, v) => { await tick(); const ok = await s.create(k, v); await tick(); return ok; }, del: async (k) => { await tick(); await s.del(k); },
    list: async (p) => { await tick(); return s.list(p); } };
};
let passed = 0;
const step = async (name, fn) => { await fn(); passed++; console.log("  ✓", name); };

async function setup() {
  const store = slowStore(), sent = [];
  const api = { sendMessage: async (chatId, text, opts) => { sent.push({ text, opts }); return {}; } };
  const [buyer, seller, arb] = [0, 0, 0].map(() => Keypair.generate());
  const params = { buyer: buyer.publicKey.toBase58(), nonce: "00112233aabbccdd", chatId: "-1", seller: seller.publicKey.toBase58(),
    arbitrator: arb.publicKey.toBase58(), arbFeeBps: 300, fallbackBps: 5000, windowDays: 14, token: "SOL", amount: "0.5", days: 7,
    terms: "logo", dealId: "1", expires: Math.floor(Date.now() / 1000) + 3600 };
  const hash = E.toHex(E.termsHash(params));
  await store.set("p:" + hash, { ...params, buyerId: "1", sellerId: "2", arbId: "3", createdAt: Date.now() });
  const digest = E.consentDigest(E.consentTermsFor(cfg.programId, params, cfg.tokens));
  const sign = (kp, role) => ed25519.sign(new TextEncoder().encode(E.consentMessage(role, digest, params.expires)), kp.secretKey.slice(0, 32));
  return { store, api, sent, hash, sSig: sign(seller, "seller"), aSig: sign(arb, "arbitrator") };
}
const fundingLinks = (sent) => sent.filter((m) => JSON.stringify(m.opts || {}).includes("a=create"));

await step("seller and arbitrator signing at the same moment: both signatures kept, funding link posted", async () => {
  for (let run = 0; run < 200; run++) {
    const x = await setup();
    await Promise.all([recordConsent(cfg, x.store, x.api, x.hash, "s", x.sSig), recordConsent(cfg, x.store, x.api, x.hash, "a", x.aSig)]);
    assert.ok(fundingLinks(x.sent).length >= 1, `run ${run}: no funding link — a signature was lost`);
    assert.ok(fundingLinks(x.sent).length <= 1, `run ${run}: funding link posted ${fundingLinks(x.sent).length} times`);
  }
});

await step("the same person double-tapping: one 'signed' message, no duplicate links", async () => {
  for (let run = 0; run < 200; run++) {
    const x = await setup();
    await Promise.all([recordConsent(cfg, x.store, x.api, x.hash, "s", x.sSig), recordConsent(cfg, x.store, x.api, x.hash, "s", x.sSig)]);
    assert.equal(x.sent.filter((m) => /signed the deal terms/.test(m.text)).length, 1, `run ${run}`);
    await Promise.all([recordConsent(cfg, x.store, x.api, x.hash, "a", x.aSig), recordConsent(cfg, x.store, x.api, x.hash, "a", x.aSig)]);
    assert.equal(fundingLinks(x.sent).length, 1, `run ${run}: ${fundingLinks(x.sent).length} funding links`);
  }
});

console.log(`\nbot-consent-race: ${passed} passed`);
