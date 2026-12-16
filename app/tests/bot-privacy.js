// Spam limits, /forget and retention, with a fake Telegram API (no chain needed).
//   node tests/bot-privacy.js
import assert from "node:assert/strict";
import { Keypair } from "@solana/web3.js";
import { createBot, makeConfig, allow, LIMITS, forgetUser, cleanupPending, ensureWebhook, INACTIVE_TTL } from "../bot/core.js";
import { memoryStore } from "../bot/stores.js";

const cfg = makeConfig({ BOT_TOKEN: "123456:TEST", WEB_URL: "https://tejime.io" });
let passed = 0;
const step = async (name, fn) => { await fn(); passed++; console.log("  ✓", name); };

function harness() {
  const store = memoryStore();
  const bot = createBot(cfg, store);
  bot.botInfo = { id: 999, is_bot: true, first_name: "Tejime", username: "tejimebot", can_join_groups: true,
    can_read_all_group_messages: false, supports_inline_queries: false };
  const sent = [];
  bot.api.config.use(async (prev, method, payload) => {
    sent.push({ method, payload });
    if (method === "getWebhookInfo") return { ok: true, result: { url: "" } };
    return { ok: true, result: method === "sendMessage" ? { message_id: sent.length, date: 0, chat: { id: payload.chat_id, type: "group" }, text: payload.text } : true };
  });
  let uid = 1;
  const msg = (from, text, chat = -100) => bot.handleUpdate({ update_id: uid++, message: { message_id: uid, date: 0,
    chat: { id: chat, type: "group", title: "x" }, from, text,
    entities: [{ type: "bot_command", offset: 0, length: text.split(" ")[0].length }] } });
  const lastText = () => [...sent].reverse().find((s) => s.method === "sendMessage")?.payload.text;
  return { store, bot, sent, msg, lastText };
}
const user = (id, username) => ({ id, is_bot: false, first_name: username, username });
async function verified(store, u) {
  const w = Keypair.generate().publicKey.toBase58();
  await store.set("vw:" + u.id, w); await store.set("vwo:" + w, String(u.id));
  return w;
}

await step("sliding-window limit allows max hits, then refuses, then allows again later", async () => {
  const s = memoryStore();
  const [max, win] = LIMITS.wallet;
  for (let i = 0; i < max; i++) assert.equal(await allow(s, "wallet", "1", 1_000_000), true);
  assert.equal(await allow(s, "wallet", "1", 1_000_000), false);
  assert.equal(await allow(s, "wallet", "2", 1_000_000), true, "limits are per user");
  assert.equal(await allow(s, "wallet", "1", 1_000_000 + win * 1000 + 1), true);
});

await step("one buyer can't flood: 5 proposals an hour", async () => {
  const h = harness();
  const b = user(1, "b1"), sl = user(2, "s1"), a = user(3, "a1");
  for (const u of [b, sl, a]) { await h.msg(u, "/help"); await verified(h.store, u); }
  for (let i = 0; i < 5; i++) {
    await h.msg(b, `/escrow 1 SOL @s1 7 @a1 item ${i}`);
    assert.match(h.lastText(), /Proposed deal/);
  }
  await h.msg(b, "/escrow 1 SOL @s1 7 @a1 one too many");
  assert.match(h.lastText(), /proposed a lot of deals/);
});

await step("many buyers can't flood one victim seller: 10 a day per named seller", async () => {
  const h = harness();
  const victim = user(50, "victim"), a = user(51, "arb");
  for (const u of [victim, a]) { await h.msg(u, "/help"); await verified(h.store, u); }
  for (let i = 0; i < 11; i++) {
    const b = user(100 + i, "buyer" + i);
    await h.msg(b, "/help"); await verified(h.store, b);
    await h.msg(b, `/escrow 1 SOL @victim 7 @arb thing`);
    if (i < 10) assert.match(h.lastText(), /Proposed deal/, `buyer ${i}`);
    else assert.match(h.lastText(), /named in many deals today/);
  }
});

await step("per-chat cap: 30 new deals a day in one chat", async () => {
  const h = harness();
  for (let i = 0; i < 30; i++) assert.equal(await allow(h.store, "proposeChat", "-100"), true);
  const b = user(7, "b7"), s = user(8, "s8"), a = user(9, "a9");
  for (const u of [b, s, a]) { await h.msg(u, "/help"); await verified(h.store, u); }
  await h.msg(b, "/escrow 1 SOL @s8 7 @a9 thing");
  assert.match(h.lastText(), /This chat has reached today's limit/);
});

await step("/forget deletes identity and pending proposals, keeps open deals until they settle", async () => {
  const h = harness();
  const b = user(1, "alice"), s = user(2, "bob"), a = user(3, "carol");
  for (const u of [b, s, a]) { await h.msg(u, "/help"); await verified(h.store, u); }
  await h.msg(b, "/escrow 1 SOL @bob 7 @carol logo");
  assert.equal((await h.store.list("p:")).length, 1);
  await h.store.set("d:SomeDeal111", { chatId: "-100", buyerId: "1", sellerId: "2", arbId: "3" });
  await h.store.set("v:" + "ab".repeat(16), { userId: "1", wallet: "x", expires: 9e9 });
  const wallet = await h.store.get("vw:1");

  await h.msg(b, "/forget");
  const t = h.lastText();
  assert.match(t, /Deleted your verified wallet/);
  assert.match(t, /1 unfunded deal proposal/);
  assert.match(t, /1 open deal/);
  for (const k of ["vw:1", "vwo:" + wallet, "un:1", "u:alice", "seen:1", "v:" + "ab".repeat(16)]) assert.equal(await h.store.get(k), null, k);
  assert.equal((await h.store.list("p:")).length, 0, "pending proposal kept");
  assert.ok(await h.store.get("d:SomeDeal111"), "open deal deleted");
  assert.ok(await h.store.get("vw:2"), "another user's wallet deleted");
});

await step("/forget doesn't delete a username that now belongs to someone else", async () => {
  const s = memoryStore();
  await s.set("un:1", "sam"); await s.set("u:sam", "2"); // username moved to user 2
  await forgetUser(s, "1");
  assert.equal(await s.get("u:sam"), "2");
});

await step("retention: expired links, old limits, inactive wallets and settled deals are removed", async () => {
  const s = memoryStore();
  const now = Date.now(), sec = Math.floor(now / 1000), today = Math.floor(now / 864e5);
  await s.set("p:old", { expires: sec - 1, createdAt: now }); await s.set("p:live", { expires: sec + 999, createdAt: now });
  await s.set("v:old", { expires: sec - 1 }); await s.set("v:live", { expires: sec + 999 });
  await s.set("rl:wallet:1", [now - 3 * 864e5]); await s.set("rl:wallet:2", [now - 1000]);
  await s.set("vw:1", "W1"); await s.set("vwo:W1", "1"); await s.set("seen:1", today - INACTIVE_TTL / 86400 - 1);
  await s.set("vw:2", "W2"); await s.set("vwo:W2", "2"); await s.set("seen:2", today - 10);
  const closed = "11111111111111111111111111111112", open = "So11111111111111111111111111111111111111112";
  await s.set("d:" + closed, {}); await s.set("d:" + open, {});
  const conn = { getAccountInfo: async (pk) => (pk.toBase58() === closed ? null : { data: Buffer.alloc(0) }) };
  await cleanupPending(s, conn, now);
  assert.deepEqual((await s.list("p:")).sort(), ["p:live"]);
  assert.deepEqual((await s.list("v:")).sort(), ["v:live"]);
  assert.deepEqual((await s.list("rl:")).sort(), ["rl:wallet:2"]);
  assert.equal(await s.get("vw:1"), null); assert.equal(await s.get("vwo:W1"), null);
  assert.equal(await s.get("vw:2"), "W2");
  assert.deepEqual((await s.list("d:")).sort(), ["d:" + open]);
});

await step("webhook re-registers when the command list or token changes, and when Telegram's record drifts", async () => {
  const h = harness();
  assert.equal(await ensureWebhook(cfg, h.store, h.bot.api), true);
  assert.equal(await ensureWebhook(cfg, h.store, h.bot.api), false);
  assert.ok(h.sent.some((x) => x.method === "setMyCommands" && x.payload.commands.some((c) => c.command === "forget")));
  const rotated = makeConfig({ BOT_TOKEN: "123456:ROTATED", WEB_URL: "https://tejime.io" });
  assert.equal(await ensureWebhook(rotated, h.store, h.bot.api), true, "token rotation not noticed");
  assert.equal(await ensureWebhook(rotated, h.store, h.bot.api, { check: true }), true, "drift not noticed (fake Telegram reports no webhook)");
});

await step("bot refuses to start against a different cluster or program", async () => {
  assert.throws(() => makeConfig({ CLUSTER: "mainnet" }), /this build is for devnet/);
  assert.throws(() => makeConfig({ PROGRAM_ID: "11111111111111111111111111111111" }), /this build is for/);
});

console.log(`\nbot-privacy: ${passed} passed`);
