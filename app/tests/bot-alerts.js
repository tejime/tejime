// Operator alerts, health and /status, with a fake RPC and fake Telegram.
//   node tests/bot-alerts.js
import assert from "node:assert/strict";
import { makeConfig, alert, health, checkStall, pollChain, cleanupPending, createBot, MAX_PAGES, deliver } from "../bot/core.js";
import { memoryStore } from "../bot/stores.js";

const ADMIN = "777";
const cfg = makeConfig({ BOT_TOKEN: "123456:TEST", WEB_URL: "https://tejime.io", ADMIN_CHAT_ID: ADMIN });
let passed = 0;
const step = async (name, fn) => { await fn(); passed++; console.log("  ✓", name); };
const fakeApi = () => { const sent = []; return { sent, sendMessage: async (chatId, text) => { sent.push({ chatId: String(chatId), text }); return {}; } }; };
const toAdmin = (api) => api.sent.filter((m) => m.chatId === ADMIN);
function fakeChain(n, txFor) {
  const sigs = Array.from({ length: n }, (_, i) => "sig" + String(i).padStart(6, "0"));
  return { sigs,
    async getSignaturesForAddress(_pk, { until, limit = 1000, before } = {}) {
      let newest = before ? sigs.indexOf(before) - 1 : sigs.length - 1; const stop = until ? sigs.indexOf(until) : -1; const out = [];
      for (let i = newest; i > stop && out.length < limit; i--) out.push({ signature: sigs[i], err: null }); return out; },
    async getTransaction(sig) { return txFor ? txFor(sig) : { meta: { err: null, logMessages: [] } }; },
    async getAccountInfo() { return null; } };
}
const quiet = (fn) => async (...a) => { const e = console.error; console.error = () => {}; try { return await fn(...a); } finally { console.error = e; } };

await step("an alert reaches the operator once an hour per kind, and is logged", quiet(async () => {
  const store = memoryStore(), api = fakeApi(), t = 1_800_000_000_000;
  assert.equal(await alert(cfg, store, api, "tx-skipped", "first", t), true);
  assert.equal(await alert(cfg, store, api, "tx-skipped", "again", t + 60_000), false);
  assert.equal(await alert(cfg, store, api, "poll-lag", "other kind", t + 60_000), true);
  assert.equal(await alert(cfg, store, api, "tx-skipped", "next hour", t + 3_600_000), true);
  assert.equal(toAdmin(api).length, 3);
  assert.match(toAdmin(api)[0].text, /Tejime alert: tx-skipped/);
  assert.equal((await store.list("alertlog:")).length, 3);
}));

await step("with no operator configured, alerts are logged but sent to no one", quiet(async () => {
  const store = memoryStore(), api = fakeApi();
  await alert(makeConfig({ BOT_TOKEN: "x" }), store, api, "poll-lag", "x");
  assert.equal(api.sent.length, 0);
  assert.equal((await store.list("alertlog:")).length, 1);
}));

await step("a transaction skipped after 5 failures alerts the operator", quiet(async () => {
  const store = memoryStore(), api = fakeApi();
  const chain = fakeChain(3, (sig) => { if (sig === "sig000001") throw new Error("503"); return { meta: { err: null, logMessages: [] } }; });
  await store.set("cursor", chain.sigs[0]);
  for (let i = 0; i < 5; i++) await pollChain(cfg, store, api, chain, Date.now() + i * 60_000);
  assert.equal(toAdmin(api).length, 1);
  assert.match(toAdmin(api)[0].text, /sig000001 failed 5 times/);
}));

await step("a backlog too big for one run alerts the operator", quiet(async () => {
  const store = memoryStore(), api = fakeApi(), chain = fakeChain(MAX_PAGES * 1000 + 5);
  await store.set("cursor", chain.sigs[0]);
  await pollChain(cfg, store, api, chain);
  assert.match(toAdmin(api)[0].text, /poll-lag/);
  assert.equal((await health(store)).ok, false);
}));

await step("a chat message given up on alerts the operator", quiet(async () => {
  const store = memoryStore();
  await deliver(store, { sendMessage: async () => { throw Object.assign(new Error("Bad Gateway"), { error_code: 502 }); } }, "-5", "💳 Funded. 1 SOL");
  const api = { sent: [], sendMessage: async (chatId, text) => {
    if (String(chatId) === "-5") throw Object.assign(new Error("Forbidden: bot was kicked"), { error_code: 403 });
    api.sent.push({ chatId: String(chatId), text }); return {}; } };
  const chain = fakeChain(1);
  await store.set("cursor", chain.sigs[0]);
  await pollChain(cfg, store, api, chain, Date.now() + 3_600_000);
  assert.match(toAdmin(api)[0].text, /message-dropped/);
  assert.match(toAdmin(api)[0].text, /Funded/);
}));

await step("health: ok right after a poll, not ok once the poller has been quiet 10 minutes; the webhook then alerts", quiet(async () => {
  const store = memoryStore(), api = fakeApi(), chain = fakeChain(2), t = Date.now();
  await store.set("cursor", chain.sigs[0]);
  await pollChain(cfg, store, api, chain, t);
  assert.equal((await health(store, t + 60_000)).ok, true);
  assert.equal((await health(store, t + 11 * 60_000)).ok, false);
  await checkStall(cfg, store, api, t + 5 * 60_000);
  assert.equal(toAdmin(api).length, 0, "alerted too early");
  await checkStall(cfg, store, api, t + 11 * 60_000);
  assert.match(toAdmin(api)[0].text, /No successful chain poll for 11 minutes/);
}));

await step("/status answers only the operator; /myid answers anyone", async () => {
  const store = memoryStore();
  const bot = createBot(cfg, store);
  bot.botInfo = { id: 9, is_bot: true, first_name: "T", username: "tejimebot", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false };
  const sent = [];
  bot.api.config.use(async (prev, method, payload) => { sent.push({ method, payload }); return { ok: true, result: { message_id: 1, date: 0, chat: { id: 1, type: "private" } } }; });
  let u = 1;
  const say = (id, text) => bot.handleUpdate({ update_id: u++, message: { message_id: u, date: 0, chat: { id, type: "private" },
    from: { id, is_bot: false, first_name: "x" }, text, entities: [{ type: "bot_command", offset: 0, length: text.length }] } });
  await say(12345, "/status");
  assert.equal(sent.length, 0, "a non-operator got a /status reply");
  await say(Number(ADMIN), "/status");
  assert.match(sent.at(-1).payload.text, /Last chain poll/);
  await say(12345, "/myid");
  assert.match(sent.at(-1).payload.text, /12345/);
});

await step("alert logs are deleted after 7 days", async () => {
  const store = memoryStore(), now = Date.now();
  await store.set(`alertlog:${now - 8 * 864e5}:x`, { kind: "x", at: now - 8 * 864e5 });
  await store.set(`alertlog:${now - 864e5}:y`, { kind: "y", at: now - 864e5 });
  await store.set(`alertsent:x:1`, now - 8 * 864e5);
  await cleanupPending(store, null, now);
  assert.deepEqual((await store.list("alertlog:")).length, 1);
  assert.deepEqual(await store.list("alertsent:"), []);
});

console.log(`\nbot-alerts: ${passed} passed`);
