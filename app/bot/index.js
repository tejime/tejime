// Local runner (for development): long-polling instead of a webhook, and a
// chain check every 15 seconds. Production runs as Netlify functions
// (netlify/functions/telegram.mjs and chain-poll.mjs) using the same core.
import "dotenv/config";
import { createBot, makeConfig, pollChain, COMMANDS } from "./core.js";
import { fileStore } from "./stores.js";

const cfg = makeConfig(process.env);
if (!cfg.token) throw new Error("Set BOT_TOKEN in .env");
const store = await fileStore(process.env.DATA_FILE || "./escrow-data.json");
const bot = createBot(cfg, store);

// Long polling can't run while a webhook is set. If one is, this token is
// probably the live bot's: taking over would send real users' messages to
// this laptop. Use a separate test bot from @BotFather instead.
const hook = await bot.api.getWebhookInfo();
if (hook.url && !process.argv.includes("--take-over-live-bot")) {
  console.error(`This bot token has a live webhook (${hook.url}). Refusing to take it over.
Use a separate test bot token, or pass --take-over-live-bot if you really mean to.`);
  process.exit(1);
}
await bot.api.deleteWebhook();
await bot.api.setMyCommands(COMMANDS);
setInterval(() => pollChain(cfg, store, bot.api).catch((e) => console.error("poll", e.message)), 15_000);
console.log(`Tejime bot (local) on ${cfg.cluster}, program ${cfg.programId.toBase58()}`);
bot.start();
