// Receives a signed wallet-proof from the signing page and links the wallet
// to the Telegram account that asked for it.
import { Api } from "grammy";
import { makeConfig, verifyWallet } from "../../bot/core.js";
import { blobStore } from "../../bot/stores.js";

const env = () => Object.fromEntries(
  ["BOT_TOKEN", "WEB_URL", "RPC_URL", "CLUSTER", "PROGRAM_ID", "ADMIN_CHAT_ID"].map((k) => [k, Netlify.env.get(k)]));
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export default async (req) => {
  if (Number(req.headers.get("content-length") || 0) > 2048) return json(413, { error: "Too large" });
  let body;
  try { body = await req.json(); } catch { return json(400, { error: "Bad request" }); }
  const { n, sig } = body || {};
  if (typeof sig !== "string" || sig.length > 200) return json(400, { error: "Bad request" });
  const cfg = makeConfig(env());
  let v;
  try {
    v = await verifyWallet(blobStore(), n, Buffer.from(sig, "base64"));
  } catch (e) {
    return json(400, { error: e.message });
  }
  if (cfg.token) {
    await new Api(cfg.token).sendMessage(v.userId, `✅ Wallet verified: <code>${v.wallet}</code>`, { parse_mode: "HTML" })
      .catch((e) => console.error("verify dm", e.message));
  }
  return json(200, { ok: true, wallet: v.wallet });
};

export const config = { path: "/api/verify", method: ["POST"] };
