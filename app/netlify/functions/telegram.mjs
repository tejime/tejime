// Receives Telegram updates (webhook) and runs the bot's command handlers.
import { webhookCallback } from "grammy";
import { Api } from "grammy";
import { createBot, makeConfig, webhookSecret, checkStall } from "../../bot/core.js";
import { blobStore } from "../../bot/stores.js";

const env = () => Object.fromEntries(
  ["BOT_TOKEN", "WEB_URL", "RPC_URL", "CLUSTER", "PROGRAM_ID", "ADMIN_CHAT_ID"].map((k) => [k, Netlify.env.get(k)]));

let handle;
export default async (req, context) => {
  const cfg = makeConfig(env());
  if (!cfg.token) return new Response("Bot token not configured", { status: 503 });
  const store = blobStore();
  if (!handle) {
    const bot = createBot(cfg, store);
    handle = webhookCallback(bot, "std/http", { secretToken: webhookSecret(cfg.token) });
  }
  const res = await handle(req);
  // The poller can't report its own death; any incoming message checks on it.
  if (res.status === 200) {
    const check = checkStall(cfg, store, new Api(cfg.token)).catch((e) => console.error("stall check", e.message));
    if (context?.waitUntil) context.waitUntil(check); else await check;
  }
  return res;
};

export const config = { path: "/api/telegram", method: ["POST"] };
