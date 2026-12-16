// Chain-polling edge cases with a fake RPC and a fake Telegram (no network):
// long backlogs, poison logs, RPC nulls and errors, overlapping runs, and
// Telegram send failures with retry.
//   node tests/bot-poll.js
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Keypair, PublicKey } from "@solana/web3.js";
import * as E from "../web/escrow-client.js";
import { makeConfig, pollChain, flushOutbox, deliver, onEvent, MAX_PAGES } from "../bot/core.js";
import { memoryStore } from "../bot/stores.js";

const cfg = makeConfig({ BOT_TOKEN: "123456:TEST", WEB_URL: "https://tejime.io" });
const PID = cfg.programId.toBase58();
let passed = 0;
const step = async (name, fn) => { await fn(); passed++; console.log("  ✓", name); };

// ---- fake RPC: a list of signatures (oldest first) and what getTransaction returns for each
function fakeChain(n, { txFor = () => ({ meta: { err: null, logMessages: [] } }), accounts = {} } = {}) {
  const sigs = Array.from({ length: n }, (_, i) => "sig" + String(i).padStart(6, "0"));
  const calls = { getTransaction: 0, pages: 0 };
  return {
    sigs, calls,
    async getSignaturesForAddress(_pk, { until, limit = 1000, before } = {}) {
      calls.pages++;
      let newest = sigs.length - 1;
      if (before) newest = sigs.indexOf(before) - 1;
      const stop = until ? sigs.indexOf(until) : -1;
      const out = [];
      for (let i = newest; i > stop && out.length < limit; i--) out.push({ signature: sigs[i], err: null });
      return out;
    },
    async getTransaction(sig) { calls.getTransaction++; return txFor(sig); },
    async getAccountInfo(pk) { const a = accounts[pk.toBase58()]; if (a instanceof Error) throw a; return a ?? null; },
  };
}
const fakeApi = (failTimes = 0) => {
  const sent = []; let fails = failTimes;
  return { sent, sendMessage: async (chatId, text) => {
    if (fails > 0) { fails--; const e = new Error("Bad Gateway"); e.error_code = 502; throw e; }
    sent.push({ chatId, text }); return {};
  } };
};

await step(`a backlog of 2,500 transactions is read across pages and processed oldest first`, async () => {
  const store = memoryStore(), chain = fakeChain(2501);
  await store.set("cursor", chain.sigs[0]);
  const n = await pollChain(cfg, store, fakeApi(), chain);
  assert.equal(n, 2500);
  assert.equal(chain.calls.pages, 3);
  assert.equal(await store.get("cursor"), chain.sigs[2500]);
});

await step(`a backlog beyond ${MAX_PAGES * 1000} records a lag alert and processes nothing out of order`, async () => {
  const store = memoryStore(), chain = fakeChain(MAX_PAGES * 1000 + 10);
  await store.set("cursor", chain.sigs[0]);
  assert.equal(await pollChain(cfg, store, fakeApi(), chain), 0);
  assert.equal(await store.get("cursor"), chain.sigs[0]);
  assert.ok(await store.get("alert:lag"));
  assert.equal(chain.calls.getTransaction, 0);
});

await step("a poison log line (malformed event inside Tejime's frame) doesn't wedge polling", async () => {
  const store = memoryStore();
  const disc = createHash("sha256").update("event:DealSettled").digest().subarray(0, 8);
  const poison = { meta: { err: null, logMessages: [`Program ${PID} invoke [1]`, "Program data: " + Buffer.concat([disc, Buffer.alloc(5)]).toString("base64"), `Program ${PID} success`] } };
  const chain = fakeChain(4, { txFor: (sig) => (sig === "sig000002" ? poison : { meta: { err: null, logMessages: [] } }) });
  await store.set("cursor", chain.sigs[0]);
  assert.equal(await pollChain(cfg, store, fakeApi(), chain), 3);
  assert.equal(await store.get("cursor"), chain.sigs[3]);
});

await step("a transaction the RPC can't return yet stops the run without moving past it", async () => {
  const store = memoryStore();
  let ready = false;
  const chain = fakeChain(5, { txFor: (sig) => (sig === "sig000003" && !ready ? null : { meta: { err: null, logMessages: [] } }) });
  await store.set("cursor", chain.sigs[0]);
  assert.equal(await pollChain(cfg, store, fakeApi(), chain), 2);
  assert.equal(await store.get("cursor"), "sig000002");
  ready = true;
  assert.equal(await pollChain(cfg, store, fakeApi(), chain), 2);
  assert.equal(await store.get("cursor"), "sig000004");
});

await step("an RPC error is retried; after 5 failures the transaction is skipped with an alert", async () => {
  const store = memoryStore();
  const chain = fakeChain(4, { txFor: (sig) => { if (sig === "sig000002") throw new Error("503 Service Unavailable"); return { meta: { err: null, logMessages: [] } }; } });
  await store.set("cursor", chain.sigs[0]);
  for (let i = 1; i <= 4; i++) {
    await pollChain(cfg, store, fakeApi(), chain);
    assert.equal(await store.get("cursor"), "sig000001", `moved past a failing tx on try ${i}`);
  }
  await pollChain(cfg, store, fakeApi(), chain);
  assert.equal(await store.get("cursor"), "sig000003");
  assert.ok(await store.get("alert:skipped:sig000002"));
});

await step("an RPC error while checking a deal account is retried, not treated as 'no deal'", async () => {
  const store = memoryStore();
  const deal = Keypair.generate().publicKey.toBase58();
  await store.set("d:" + deal, { chatId: "-1", buyerId: "1", sellerId: "2", buyer: "B", seller: "S", arbitrator: "A", token: "SOL" });
  const conn = { getAccountInfo: async () => { throw new Error("429 Too Many Requests"); } };
  await assert.rejects(onEvent(cfg, store, fakeApi(), { name: "DealDelivered", deal, reviewDeadline: 0 }, "x", conn), /429/);
});

await step("overlapping runs: a second poll while one holds the lease does nothing", async () => {
  const store = memoryStore(), chain = fakeChain(3);
  await store.set("cursor", chain.sigs[0]);
  await store.set("pollLease", Date.now());
  assert.equal(await pollChain(cfg, store, fakeApi(), chain), 0);
  assert.equal(chain.calls.pages, 0);
  await store.set("pollLease", Date.now() - 60_000); // a crashed run's stale lease expires
  assert.equal(await pollChain(cfg, store, fakeApi(), chain), 2);
});

await step("a settlement message Telegram rejects is queued and sent on a later poll", async () => {
  const store = memoryStore();
  const deal = Keypair.generate().publicKey.toBase58();
  await store.set("d:" + deal, { chatId: "-1", buyerId: "1", sellerId: "2", buyer: "B", seller: "S", arbitrator: "A", token: "SOL" });
  const api = fakeApi(1);
  const conn = { getAccountInfo: async () => null }; // account closed: really settled
  await onEvent(cfg, store, api, { name: "DealSettled", deal, kind: "released", toBuyer: 0n, toSeller: 992_500_000n, toArbitrator: 0n, softwareFee: 7_500_000n }, "sigX", conn);
  assert.equal(api.sent.length, 0);
  assert.equal((await store.list("ob:")).length, 1);
  assert.equal(await store.get("d:" + deal), null, "deal tracking should still end");
  assert.equal(await flushOutbox(store, api, Date.now()), 0, "retried before its backoff");
  assert.equal(await flushOutbox(store, api, Date.now() + 120_000), 1);
  assert.match(api.sent[0].text, /Released/);
  assert.equal((await store.list("ob:")).length, 0);
});

await step("a message to a chat the bot was removed from is dropped, not retried forever", async () => {
  const store = memoryStore();
  await deliver(store, { sendMessage: async () => { throw Object.assign(new Error("Bad Gateway"), { error_code: 502 }); } }, "-9", "hi");
  assert.equal((await store.list("ob:")).length, 1);
  await flushOutbox(store, { sendMessage: async () => { throw Object.assign(new Error("Forbidden: bot was kicked"), { error_code: 403 }); } }, Date.now() + 3_600_000);
  assert.equal((await store.list("ob:")).length, 0);
});

await step("a crash after posting but before saving the cursor doesn't post twice on replay", async () => {
  // Two real-looking settlements in one transaction, for two tracked deals.
  const deals = [Keypair.generate().publicKey.toBase58(), Keypair.generate().publicKey.toBase58()];
  const disc = createHash("sha256").update("event:DealSettled").digest().subarray(0, 8);
  const u64 = (v) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(v)); return b; };
  const line = (deal) => "Program data: " + Buffer.concat([disc, new PublicKey(deal).toBuffer(), Buffer.from([0]),
    u64(0), u64(992_500_000), u64(0), u64(7_500_000)]).toString("base64");
  const tx = { meta: { err: null, logMessages: [`Program ${PID} invoke [1]`, line(deals[0]), line(deals[1]), `Program ${PID} success`] } };
  const chain = fakeChain(2, { txFor: () => tx }); // accounts: none → both deals closed, i.e. really settled
  const store = memoryStore();
  await store.set("cursor", chain.sigs[0]);
  // Re-create tracking each run, as if the first run's deletes were lost too: only the idempotency record stops a repeat.
  const track = async () => { for (const d of deals) await store.set("d:" + d, { chatId: "-1", buyerId: "1", sellerId: "2", buyer: "B", seller: "S", arbitrator: "A", token: "SOL" }); };
  await track();
  const api = fakeApi();
  // Crash: saving the cursor fails once, after both messages went out.
  const realSet = store.set.bind(store);
  let crashed = false;
  store.set = async (k, v) => { if (k === "cursor" && !crashed) { crashed = true; throw new Error("crash"); } return realSet(k, v); };
  await assert.rejects(pollChain(cfg, store, api, chain), /crash/);
  assert.equal(api.sent.length, 2);
  assert.equal(await store.get("cursor"), chain.sigs[0], "cursor moved despite the crash");
  await track();
  await pollChain(cfg, store, api, chain, Date.now() + 60_000);
  assert.equal(api.sent.length, 2, "an update was posted twice after the replay");
  assert.equal(await store.get("cursor"), chain.sigs[1]);
});

await step("idempotency records are cleaned up after 7 days", async () => {
  const store = memoryStore(), now = Date.now();
  await store.set("ev:old:0", now - 8 * 864e5); await store.set("ev:new:0", now - 864e5);
  const { cleanupPending } = await import("../bot/core.js");
  await cleanupPending(store, null, now);
  assert.deepEqual(await store.list("ev:"), ["ev:new:0"]);
});

console.log(`\nbot-poll: ${passed} passed`);
