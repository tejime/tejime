// Receives signatures on a proposed change to an open deal (extend a deadline,
// replace the arbitrator) from the deal page, checks them against the deal's
// current on-chain state, and posts progress to the deal's chat.
import { Api } from "grammy";
import { Connection } from "@solana/web3.js";
import { makeConfig, recordAmendment, allow } from "../../bot/core.js";
import { blobStore } from "../../bot/stores.js";

const env = () => Object.fromEntries(["BOT_TOKEN", "WEB_URL", "RPC_URL", "CLUSTER", "PROGRAM_ID", "ADMIN_CHAT_ID"].map((k) => [k, Netlify.env.get(k)]));
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export default async (req, context) => {
  if (Number(req.headers.get("content-length") || 0) > 4096) return json(413, { error: "Too large" });
  let body;
  try { body = await req.json(); } catch { return json(400, { error: "Bad request" }); }
  const { deal, a, sigs } = body || {};
  if (typeof deal !== "string" || !B58.test(deal) || typeof a !== "object" || typeof sigs !== "object") return json(400, { error: "Bad request" });
  const store = blobStore();
  if (!(await allow(store, "amend", context?.ip || "unknown"))) return json(429, { error: "Too many attempts. Please wait a few minutes." });
  const cfg = makeConfig(env());
  try {
    const conn = new Connection(cfg.rpcUrl, "confirmed");
    const out = await recordAmendment(cfg, store, new Api(cfg.token), conn, deal, a, sigs);
    return json(200, { ok: true, ...out });
  } catch (e) {
    return json(400, { error: e.message });
  }
};

export const config = { path: "/api/amend", method: ["POST"] };
