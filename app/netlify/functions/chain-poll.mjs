// Runs every minute: registers the Telegram webhook if needed, then posts
// chat updates for any new on-chain deal activity since the last run.
// Repeated failures alert the operator (ADMIN_CHAT_ID).
import { Api } from "grammy";
import { Connection } from "@solana/web3.js";
import { makeConfig, pollChain, ensureWebhook, cleanupPending, alert } from "../../bot/core.js";
import { blobStore } from "../../bot/stores.js";

const env = () => Object.fromEntries(
  ["BOT_TOKEN", "WEB_URL", "RPC_URL", "CLUSTER", "PROGRAM_ID", "ADMIN_CHAT_ID"].map((k) => [k, Netlify.env.get(k)]));

export default async () => {
  const cfg = makeConfig(env());
  if (!cfg.token) { console.log("BOT_TOKEN not set yet; skipping"); return; }
  const store = blobStore();
  const api = new Api(cfg.token);
  const hourly = new Date().getUTCMinutes() === 0;
  try {
    if (await ensureWebhook(cfg, store, api, { check: hourly })) console.log("Webhook registered");
    const n = await pollChain(cfg, store, api);
    if (n) console.log(`Processed ${n} transaction(s)`);
    await store.set("health:pollFailures", 0);
    if (hourly) await cleanupPending(store, new Connection(cfg.rpcUrl));
  } catch (e) {
    const fails = ((await store.get("health:pollFailures").catch(() => 0)) || 0) + 1;
    await store.set("health:pollFailures", fails).catch(() => {});
    console.error(`poll run failed (${fails} in a row):`, e.message);
    if (fails >= 5) await alert(cfg, store, api, "poll-failing", `The chain poller has failed ${fails} runs in a row. Last error: ${String(e.message).slice(0, 200)}`).catch(() => {});
    throw e;
  }
};

export const config = { schedule: "* * * * *" };
