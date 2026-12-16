// Receives a seller's or arbitrator's signed consent from the signing page,
// checks it against the stored deal terms, and posts progress to the chat.
import { Api } from "grammy";
import { makeConfig, recordConsent, allow } from "../../bot/core.js";
import { blobStore } from "../../bot/stores.js";

const env = () => Object.fromEntries(["BOT_TOKEN", "WEB_URL", "RPC_URL", "CLUSTER", "PROGRAM_ID", "ADMIN_CHAT_ID"].map((k) => [k, Netlify.env.get(k)]));
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

export default async (req, context) => {
  if (Number(req.headers.get("content-length") || 0) > 2048) return json(413, { error: "Too large" });
  let body;
  try { body = await req.json(); } catch { return json(400, { error: "Bad request" }); }
  const { h, r, sig } = body || {};
  if (typeof sig !== "string" || sig.length > 200) return json(400, { error: "Bad request" });
  const store = blobStore();
  if (!(await allow(store, "consent", context?.ip || "unknown"))) return json(429, { error: "Too many attempts. Please wait a few minutes." });
  const cfg = makeConfig(env());
  try {
    const out = await recordConsent(cfg, store, new Api(cfg.token), h, r, Buffer.from(sig, "base64"));
    return json(200, { ok: true, ...out });
  } catch (e) {
    return json(400, { error: e.message });
  }
};

export const config = { path: "/api/consent", method: ["POST"] };
