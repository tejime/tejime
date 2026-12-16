// Public health check for an uptime monitor: 200 when the chain poller ran in
// the last 10 minutes and isn't lagging, 503 otherwise. No personal data.
import { health } from "../../bot/core.js";
import { blobStore } from "../../bot/stores.js";

export default async () => {
  let h;
  try { h = await health(blobStore()); } catch (e) { h = { ok: false, error: "storage unavailable" }; }
  const { alertsLast24h, ...summary } = h;
  return new Response(JSON.stringify({ ...summary, alertsLast24h: (alertsLast24h || []).map((a) => ({ kind: a.kind, at: new Date(a.at).toISOString() })) }), {
    status: h.ok ? 200 : 503,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
};

export const config = { path: "/api/health", method: ["GET", "HEAD"] };
