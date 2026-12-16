// Tejime bot logic, shared by the Netlify functions and the local runner.
// The bot holds no keys and moves no funds; every action is signed by a
// user in their own wallet on the signing page.
import { randomBytes, createHash } from "node:crypto";
import { Bot, InlineKeyboard } from "grammy";
import { Connection, PublicKey } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519";
import * as E from "../web/escrow-client.js";
import { CONFIG } from "../web/config.js";

export const DEFAULTS = { arbFee: 3, fallback: 50, window: 14 }; // %, % to buyer, days
export const LINK_TTL = 3 * 86400;   // a deal must be funded within 3 days of being proposed
export const PROOF_TTL = 15 * 60;    // a wallet-proof link is valid for 15 minutes
export const INACTIVE_TTL = 365 * 86400; // verified wallets of users silent for a year are deleted

/**
 * Spam limits, as [max, window in seconds]. A per-buyer cap alone wouldn't
 * stop someone naming a victim seller over and over, so new deals are also
 * capped per named seller, per chat and in total.
 */
export const LIMITS = {
  proposeBuyer: [5, 3600], proposeBuyerDay: [20, 86400],
  proposeSeller: [10, 86400], proposeChat: [30, 86400], proposeGlobal: [500, 86400],
  wallet: [5, 3600], forget: [3, 3600], consent: [30, 600], amend: [30, 600],
};

/** Sliding-window limit. Returns true (and records the hit) if under the limit. */
export async function allow(store, kind, id, nowMs = Date.now()) {
  const [max, win] = LIMITS[kind];
  const key = `rl:${kind}:${id}`;
  const hits = ((await store.get(key)) || []).filter((t) => t > nowMs - win * 1000);
  if (hits.length >= max) return false;
  hits.push(nowMs);
  await store.set(key, hits);
  return true;
}

/**
 * Cluster, program and fee wallet come only from web/config.js (generated from
 * deploy.json). The environment may supply a private RPC URL, but if it names
 * a different cluster or program the bot refuses to start rather than run
 * against the wrong one.
 */
export function makeConfig(env) {
  const cluster = CONFIG.cluster;
  if (env.CLUSTER && env.CLUSTER !== cluster) throw new Error(`CLUSTER=${env.CLUSTER} but this build is for ${cluster}`);
  if (env.PROGRAM_ID && env.PROGRAM_ID !== CONFIG.programId) throw new Error(`PROGRAM_ID=${env.PROGRAM_ID} but this build is for ${CONFIG.programId}`);
  if (!E.TOKENS[cluster]) throw new Error(`No token list for cluster ${cluster}`);
  return {
    token: env.BOT_TOKEN,
    webUrl: env.WEB_URL || "https://tejime.io",
    rpcUrl: env.RPC_URL || CONFIG.rpc,
    cluster,
    programId: new PublicKey(CONFIG.programId),
    tokens: E.TOKENS[cluster],
    // Your own Telegram user ID (send /myid to the bot). Alerts and /status go only here.
    adminChatId: /^-?\d{1,20}$/.test(env.ADMIN_CHAT_ID || "") ? env.ADMIN_CHAT_ID : null,
  };
}

// ------------------------------------------------------------------ alerts
// Problems an operator must hear about, not just find in logs. Each kind is
// sent at most once an hour, kept in a 7-day log, and shown by /status.

export const STALL_AFTER_MS = 10 * 60_000; // no successful poll for 10 minutes = stalled

export async function alert(cfg, store, api, kind, text, nowMs = Date.now()) {
  console.error(`ALERT ${kind}: ${text}`);
  if (!(await store.create(`alertsent:${kind}:${Math.floor(nowMs / 3_600_000)}`, nowMs))) return false; // already sent this hour
  await store.set(`alertlog:${nowMs}:${kind}`, { kind, text, at: nowMs });
  if (cfg.adminChatId && api) {
    // Sent directly, not through the outbox, so a Telegram problem can't loop alerts into it.
    await api.sendMessage(cfg.adminChatId, `🚨 <b>Tejime alert: ${esc(kind)}</b>\n${esc(text)}`, { parse_mode: "HTML" })
      .catch((e) => console.error("alert send failed:", e.message));
  }
  return true;
}

/** Health summary for /status and /api/health. Contains no personal data. */
export async function health(store, nowMs = Date.now()) {
  const lastPoll = await store.get("health:lastPoll");
  const alerts = [];
  for (const k of (await store.list("alertlog:")).sort().reverse().slice(0, 10)) {
    const a = await store.get(k);
    if (a && a.at > nowMs - 864e5) alerts.push(a);
  }
  return {
    ok: !!lastPoll && nowMs - lastPoll < STALL_AFTER_MS && !(await store.get("alert:lag")),
    lastPollAgeSec: lastPoll ? Math.round((nowMs - lastPoll) / 1000) : null,
    pollFailuresInARow: (await store.get("health:pollFailures")) || 0,
    lagging: !!(await store.get("alert:lag")),
    outboxQueued: (await store.list("ob:")).length,
    pendingDeals: (await store.list("p:")).length,
    openDeals: (await store.list("d:")).length,
    alertsLast24h: alerts,
  };
}

/** Called by the webhook: if the poller has gone quiet, say so (the poller can't report its own death). */
export async function checkStall(cfg, store, api, nowMs = Date.now()) {
  const lastPoll = await store.get("health:lastPoll");
  if (lastPoll && nowMs - lastPoll > STALL_AFTER_MS)
    await alert(cfg, store, api, "poller-stalled", `No successful chain poll for ${Math.round((nowMs - lastPoll) / 60000)} minutes. Deal updates aren't being posted.`, nowMs);
}

/** Webhook secret derived from the bot token, so there's no extra secret to manage. */
export const webhookSecret = (token) => createHash("sha256").update("tejime-webhook:" + token).digest("hex").slice(0, 48);

// ------------------------------------------------------------------ helpers

const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]);
const short = (a) => a.slice(0, 4) + "…" + a.slice(-4);
const date = (ts) => new Date(ts * 1000).toUTCString().replace(":00 GMT", " UTC");
const pct = (bps) => `${bps / 100}%`;

// Store keys:
//   vw:<userId> → verified wallet     vwo:<wallet> → userId (only after a signed proof)
//   v:<nonce> → pending wallet proof
//   u:<username lowercase> → userId     un:<userId> → username
//   p:<termsHash> → pending deal         d:<dealPda> → open deal
async function remember(store, user) {
  if (!user) return;
  const today = Math.floor(Date.now() / 864e5);
  if ((await store.get("seen:" + user.id)) !== today) await store.set("seen:" + user.id, today);
  if (!user.username) return;
  const id = String(user.id), name = user.username.toLowerCase();
  if ((await store.get("un:" + id)) !== name) {
    await store.set("un:" + id, name);
    await store.set("u:" + name, id);
  }
}
const nameOf = async (store, userId) => (userId ? store.get("un:" + userId) : null);
async function label(store, userId, wallet) {
  const n = await nameOf(store, userId);
  return (n ? "@" + n + " " : "") + `<code>${wallet}</code>`;
}
/** A party by @username (must have a verified wallet) or by raw address. */
async function walletFor(store, ref) {
  if (ref.startsWith("@")) {
    const id = await store.get("u:" + ref.slice(1).toLowerCase());
    const wallet = id && (await store.get("vw:" + id));
    return wallet ? { wallet, userId: id } : null;
  }
  try {
    const pk = new PublicKey(ref);
    if (!PublicKey.isOnCurve(pk.toBytes())) return null;
    const wallet = pk.toBase58();
    return { wallet, userId: await store.get("vwo:" + wallet) };
  } catch { return null; }
}

/**
 * Finish a wallet proof: check the signature over the exact message the user
 * was shown, then link the wallet to their Telegram account. A wallet belongs
 * to whoever proved it most recently; any earlier link is removed.
 */
export async function verifyWallet(store, nonce, signature, nowSec = Math.floor(Date.now() / 1000)) {
  if (typeof nonce !== "string" || !/^[0-9a-f]{32}$/.test(nonce)) throw new Error("Bad code");
  const v = await store.get("v:" + nonce);
  if (!v) throw new Error("This link has expired or was already used. Send /wallet again.");
  if (v.expires < nowSec) { await store.del("v:" + nonce); throw new Error("This link has expired. Send /wallet again."); }
  const msg = new TextEncoder().encode(E.walletProofMessage({ ...v, nonce }));
  let ok = false;
  try { ok = ed25519.verify(Uint8Array.from(signature), msg, new PublicKey(v.wallet).toBytes()); } catch {}
  if (!ok) throw new Error("The signature doesn't match this wallet.");
  await store.del("v:" + nonce);
  const old = await store.get("vw:" + v.userId);
  if (old && old !== v.wallet) await store.del("vwo:" + old);
  const prevOwner = await store.get("vwo:" + v.wallet);
  if (prevOwner && prevOwner !== v.userId) await store.del("vw:" + prevOwner);
  await store.set("vw:" + v.userId, v.wallet);
  await store.set("vwo:" + v.wallet, v.userId);
  return v;
}

// ---------------------------------------------------------------- the bot

/** Links for the seller and arbitrator to sign their consent on the page. */
export function consentLink(webUrl, params, role) {
  return `${webUrl}/?a=consent&r=${role}&p=${Buffer.from(JSON.stringify(params)).toString("base64url")}`;
}
export function fundingLink(webUrl, params, sellerSig, arbSig) {
  const b = (x) => Buffer.from(x, "base64").toString("base64url");
  return `${webUrl}/?a=create&p=${Buffer.from(JSON.stringify(params)).toString("base64url")}&s=${b(sellerSig)}&g=${b(arbSig)}`;
}
const PRIVATE_KEYS = ["buyerId", "sellerId", "arbId", "sellerSig", "arbSig", "createdAt"];
export const linkParams = (p) => Object.fromEntries(Object.entries(p).filter(([k]) => !PRIVATE_KEYS.includes(k)));
function signKeyboard(webUrl, params, sellerSig, arbSig) {
  const rows = [];
  if (!sellerSig) rows.push([{ text: "✍️ Seller: sign the deal", url: consentLink(webUrl, params, "s") }]);
  if (!arbSig) rows.push([{ text: "⚖️ Arbitrator: sign the deal", url: consentLink(webUrl, params, "a") }]);
  return { inline_keyboard: rows };
}

/**
 * Save a seller's or arbitrator's signed consent after checking it is a valid
 * signature by their wallet over exactly the message the program will rebuild.
 * When both are in, post the funding link. Throws a user-facing error.
 */
export async function recordConsent(cfg, store, api, hash, role, sig, nowSec = Math.floor(Date.now() / 1000)) {
  if (!/^[0-9a-f]{64}$/.test(hash || "") || !["s", "a"].includes(role)) throw new Error("Bad request");
  const p = await store.get("p:" + hash);
  if (!p) throw new Error("This deal proposal wasn't found. It may have been funded, expired or deleted.");
  if (p.expires < nowSec) throw new Error("This deal proposal has expired. Ask the buyer to start a new one.");
  const params = linkParams(p);
  const digest = E.consentDigest(E.consentTermsFor(cfg.programId, params, cfg.tokens));
  const who = role === "s" ? "seller" : "arbitrator";
  const msg = new TextEncoder().encode(E.consentMessage(who, digest, p.expires));
  let ok = false;
  try { ok = ed25519.verify(Uint8Array.from(sig), msg, new PublicKey(role === "s" ? p.seller : p.arbitrator).toBytes()); } catch {}
  if (!ok) throw new Error(`That signature isn't from the ${who}'s wallet for these terms.`);
  // Each signature has its own key, so the seller and arbitrator signing at
  // the same moment can't overwrite each other. Announcements use create()
  // (write-if-new), so each is posted exactly once however many requests race.
  await store.set(`cs:${hash}:${role}`, Buffer.from(sig).toString("base64"));
  const sellerSig = await store.get(`cs:${hash}:s`), arbSig = await store.get(`cs:${hash}:a`);
  const opts = { parse_mode: "HTML", link_preview_options: { is_disabled: true } };
  if (!(sellerSig && arbSig)) {
    if (await store.create(`ann:${hash}:${role}`, Date.now())) {
      const name = await nameOf(store, role === "s" ? p.sellerId : p.arbId);
      const label = name ? `@${name} (${who})` : `The ${who}`;
      await deliver(store, api, p.chatId, `✍️ ${label} signed the deal terms in their wallet. Waiting for the ${role === "s" ? "arbitrator" : "seller"}.`,
        { ...opts, reply_markup: signKeyboard(cfg.webUrl, params, sellerSig, arbSig) });
    }
    return { done: false };
  }
  if (await store.create(`ann:${hash}:fund`, Date.now())) {
    const B = (await nameOf(store, p.buyerId)) ? "@" + (await nameOf(store, p.buyerId)) : "Buyer";
    await deliver(store, api, p.chatId,
      `✍️ The seller and the arbitrator have both signed these exact terms in their wallets. The program will check both signatures when the deal is funded.\n${B}: fund from <code>${p.buyer}</code> by ${date(p.expires)}. Nothing moves until you approve it in your wallet.`,
      { ...opts, reply_markup: { inline_keyboard: [[{ text: "💳 Buyer: fund the deal", url: fundingLink(cfg.webUrl, params, sellerSig, arbSig) }]] } });
  }
  return { done: true };
}

// ------------------------------------------------------------ amendments

const AMEND_ROLES = { b: "buyer", s: "seller", g: "arbitrator" };

/**
 * Check an amendment link payload: { n, st, arb, ext, exp } (amendment count,
 * state index, new arbitrator, extension in seconds, consent expiry).
 */
export function checkAmendParams(a) {
  const keys = Object.keys(a || {}).sort().join();
  if (keys !== "arb,exp,ext,n,st") throw new Error("Bad amendment link");
  const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
  if (!int(a.n, 0, 65535) || !int(a.st, 0, 2) || !int(a.ext, 0, E.MAX_EXTENSION_DAYS * 86400) || !int(a.exp, 1_700_000_000, 4_000_000_000))
    throw new Error("Bad amendment link");
  new PublicKey(a.arb);
  return a;
}

export function amendLink(webUrl, deal, a, sigs) {
  const q = new URLSearchParams({ a: "amend", deal, p: Buffer.from(JSON.stringify(a)).toString("base64url") });
  for (const r of ["b", "s", "g"]) if (sigs[r]) q.set(r, Buffer.from(sigs[r], "base64").toString("base64url"));
  return `${webUrl}/?${q}`;
}

/** Plain-words summary of an amendment. */
export function amendSummary(d, a, fmtWallet = (w) => `<code>${w}</code>`) {
  const parts = [];
  const what = ["delivery deadline", "review window", "arbitrator's deadline"][a.st];
  if (a.ext) parts.push(`push the ${what} back ${Math.round(a.ext / 3600) % 24 === 0 ? a.ext / 86400 + " day(s)" : Math.round(a.ext / 3600) + "h"}`);
  if (a.arb !== d.arbitrator.toBase58()) parts.push(`replace the arbitrator with ${fmtWallet(a.arb)}`);
  return parts.join(" and ");
}

/**
 * Record signatures on a proposed amendment to an open deal and post progress
 * to the deal's chat. Every signature is checked against the amendment the
 * program will rebuild from the deal's current on-chain state; a stale or
 * forged one is refused. Throws a user-facing error.
 */
export async function recordAmendment(cfg, store, api, conn, dealAddr, a, sigs, nowSec = Math.floor(Date.now() / 1000)) {
  checkAmendParams(a);
  if (a.exp < nowSec) throw new Error("This change request has expired.");
  const rec = await store.get("d:" + dealAddr);
  const d = await chainDeal(conn, cfg, dealAddr);
  if (!d) throw new Error("This deal isn't open.");
  if (d.amendCount !== a.n || E.STATES.indexOf(d.state) !== a.st) throw new Error("The deal has changed since this request was made. Start a new one from the deal page.");
  const digest = E.amendDigest({ program: cfg.programId, deal: dealAddr, amendCount: a.n, state: a.st, newArbitrator: a.arb, extendBy: a.ext, consentExpires: a.exp });
  const keyOf = { b: d.buyer.toBase58(), s: d.seller.toBase58(), g: a.arb };
  const good = {};
  for (const [r, b64] of Object.entries(sigs || {})) {
    if (!AMEND_ROLES[r] || typeof b64 !== "string" || b64.length > 200) throw new Error("Bad request");
    if (r === "g" && a.arb === d.arbitrator.toBase58()) continue; // no new arbitrator to sign
    let ok = false;
    try { ok = ed25519.verify(Uint8Array.from(Buffer.from(b64, "base64")), new TextEncoder().encode(E.amendMessage(AMEND_ROLES[r], digest, a.exp)), new PublicKey(keyOf[r]).toBytes()); } catch {}
    if (!ok) throw new Error(`The ${AMEND_ROLES[r]}'s signature doesn't match this change.`);
    good[r] = b64;
  }
  if (!Object.keys(good).length) throw new Error("No signature");
  const swap = a.arb !== d.arbitrator.toBase58();
  const ready = (good.b || good.s) && (!swap || good.g); // either party can submit with the other's signature
  if (!rec) return { ready, posted: false }; // not a deal this bot tracks: the page's link still works
  const id = E.toHex(digest);
  const link = amendLink(cfg.webUrl, dealAddr, a, good);
  const opts = { parse_mode: "HTML", link_preview_options: { is_disabled: true } };
  let posted = false;
  for (const r of Object.keys(good)) {
    if (!(await store.create(`amann:${id}:${r}`, Date.now()))) continue;
    posted = true;
    const who = AMEND_ROLES[r];
    const name = r === "b" ? await nameOf(store, rec.buyerId) : r === "s" ? await nameOf(store, rec.sellerId) : null;
    const missing = [!good.b && !good.s ? "the buyer or seller" : null, swap && !good.g ? "the new arbitrator" : null].filter(Boolean);
    const other = good.b && !good.s ? "the seller" : good.s && !good.b ? "the buyer" : "either side";
    const next = missing.length ? `Still needed: ${missing.join(" and ")}.` : `Ready: ${other} can open the link and apply it.`;
    await deliver(store, api, rec.chatId,
      `🔧 ${name ? "@" + esc(name) + " (" + who + ")" : "The " + who} signed a change to the deal: ${amendSummary(d, a)}. Valid until ${date(a.exp)}. ${next}`,
      { ...opts, reply_markup: { inline_keyboard: [[{ text: "Review the change", url: link }]] } });
  }
  return { ready, posted };
}

/** Delete a pending deal and its consent records. */
async function dropPending(store, hashKey) {
  const hash = hashKey.slice(2);
  await store.del(hashKey);
  for (const k of [`cs:${hash}:s`, `cs:${hash}:a`, `ann:${hash}:s`, `ann:${hash}:a`, `ann:${hash}:fund`]) await store.del(k);
}

export function createBot(cfg, store) {
  const bot = new Bot(cfg.token);
  const conn = new Connection(cfg.rpcUrl, "confirmed");
  const { tokens, webUrl, cluster } = cfg;
  const dealLink = (pda) => `${webUrl}/?deal=${pda}`;

  bot.use(async (ctx, next) => { await remember(store, ctx.from); await next(); });

  let lockCache = null; // the lock status changes once, ever; check at most every 10 minutes
  const HELP = `<b>Tejime</b> 手締め · close the deal, on-chain
Tejime is a front end for an open-source Solana program. Funds sit in a program account and move only by the program's rules, triggered by the buyer, the seller, or the arbitrator they both chose. The bot itself holds no keys.

<b>1.</b> Everyone involved verifies a wallet:
<code>/wallet YOUR_SOLANA_ADDRESS</code>, then sign the check message in your wallet (it can't move funds)

<b>2.</b> Buyer writes the deal:
<code>/escrow 500 USDC @seller 7 @arbitrator logo + 3 posts</code>
amount · USDC or SOL · seller · days to deliver · arbitrator (any third person both sides trust) · what's being delivered

Optional settings (put them before the description):
<code>arbfee=3</code> arbitrator's fee in % of the deal (taken from any ruling, goes 100% to the arbitrator)
<code>fallback=50</code> % to the buyer if the arbitrator never decides
<code>window=14</code> days the arbitrator has before the fallback applies

<b>3.</b> Seller and arbitrator each sign the terms in their wallet (it moves no funds; the program checks both signatures). <b>4.</b> Buyer funds from their verified wallet within 3 days. <b>5.</b> Seller delivers and marks it delivered. <b>6.</b> Buyer releases, or after 72h anyone can trigger the seller's payout.

Both sides can also agree on a split at any time, even during a dispute (a proposal stays open 7 days).
Software fee: ${pct(E.FEE_BPS)}, charged only on what the seller receives. Refunds have no fee.
<b>Group has other bots?</b> Add @tejimebot to each command so it reaches Tejime, e.g. <code>/wallet@tejimebot …</code> or <code>/escrow@tejimebot …</code>
<b>Privacy:</b> anything posted in a group is visible to its members, including wallets, amounts and terms. Use a private group with just the people in the deal. <code>/forget</code> deletes what the bot stores about you. Privacy: ${webUrl}/privacy.html · Terms: ${webUrl}/terms.html
Never share your seed phrase. This bot never asks for it.`;

  bot.command(["start", "help"], async (ctx) => {
    let lock = "";
    try {
      if (!lockCache || Date.now() - lockCache.at > 600_000) lockCache = { at: Date.now(), st: await E.programLockStatus(conn, cfg.programId) };
      const st = lockCache.st;
      lock = st.locked
        ? "\n\n🔒 <b>The program is locked.</b> No one, including Tejime, can change its rules or move deal funds."
        : `\n\n⚠️ <b>The program is not locked yet</b> (${cluster === "devnet" ? "test network" : "launch period"}). Whoever holds its upgrade key (<code>${st.authority}</code>) could still change it and move deal funds. Only use amounts you'd trust that key-holder with.`;
    } catch (e) { console.error("lock status", e.message); }
    await ctx.reply(HELP + lock, { parse_mode: "HTML" });
  });
  bot.command("chatid", (ctx) => ctx.reply(`This chat's id: ${ctx.chat.id}`));

  bot.command("wallet", async (ctx) => {
    if (!(await allow(store, "wallet", String(ctx.from.id)))) return ctx.reply("Too many wallet checks. Please wait an hour.");
    let pk;
    try {
      pk = new PublicKey(ctx.match.trim());
      if (!PublicKey.isOnCurve(pk.toBytes())) throw new Error();
    } catch {
      return ctx.reply("That's not a valid Solana wallet address. Usage: /wallet YOUR_ADDRESS");
    }
    const nonce = randomBytes(16).toString("hex");
    const v = { userId: String(ctx.from.id), wallet: pk.toBase58(), expires: Math.floor(Date.now() / 1000) + PROOF_TTL };
    await store.set("v:" + nonce, v);
    const link = `${webUrl}/?a=verify&n=${nonce}&w=${v.wallet}&u=${v.userId}&x=${v.expires}`;
    await ctx.reply(
      `To link <code>${v.wallet}</code> to your Telegram account, open this link in your wallet app and sign the check message. Signing can't move funds. The link works for 15 minutes.`,
      { parse_mode: "HTML", reply_markup: new InlineKeyboard().url("🔐 Verify wallet", link) });
  });

  bot.command("escrow", async (ctx) => {
    const m = ctx.match.trim().match(/^(\d+(?:\.\d+)?)\s+(USDC|SOL)\s+(@\w+|[1-9A-HJ-NP-Za-km-z]{32,44})\s+(\d{1,3})\s+(@\w+|[1-9A-HJ-NP-Za-km-z]{32,44})\s+(.+)$/is);
    if (!m) return ctx.reply("Usage: /escrow 500 USDC @seller 7 @arbitrator what is being delivered\nSend /help for options.");
    let [, amount, tokenRaw, sellerRef, daysRaw, arbRef, rest] = m;
    const token = tokenRaw.toUpperCase();
    const days = Number(daysRaw);

    const opts = { ...DEFAULTS };
    rest = rest.replace(/\b(arbfee|fallback|window)=(\d+(?:\.\d+)?)%?\s*/gi, (_, k, v) => {
      opts[k.toLowerCase() === "arbfee" ? "arbFee" : k.toLowerCase()] = Number(v); return "";
    }).trim();
    const terms = rest;
    if (terms.length < 3 || terms.length > 500) return ctx.reply("Describe what's being delivered (3–500 characters).");
    const uid = String(ctx.from.id);
    if (!(await allow(store, "proposeBuyer", uid)) || !(await allow(store, "proposeBuyerDay", uid)))
      return ctx.reply("You've proposed a lot of deals recently. Please wait a while before proposing another.");
    if (!(await allow(store, "proposeChat", String(ctx.chat.id)))) return ctx.reply("This chat has reached today's limit for new deals.");
    if (!(await allow(store, "proposeGlobal", "all"))) return ctx.reply("Tejime has reached today's limit for new deals. Please try again tomorrow.");
    if (days < 1 || days > 180) return ctx.reply("Days to deliver must be 1–180.");
    if (!(opts.arbFee >= 0 && opts.arbFee <= 10)) return ctx.reply("arbfee must be 0–10%.");
    if (!(opts.fallback >= 0 && opts.fallback <= 100)) return ctx.reply("fallback must be 0–100 (% to the buyer).");
    if (!(Number.isInteger(opts.window) && opts.window >= 1 && opts.window <= 90)) return ctx.reply("window must be 1–90 days.");
    try { E.toBaseUnits(amount, tokens[token].decimals); } catch { return ctx.reply(`Too many decimals for ${token}.`); }

    const buyerId = String(ctx.from.id);
    const buyerWallet = await store.get("vw:" + buyerId);
    if (!buyerWallet) return ctx.reply("Verify your wallet first: /wallet YOUR_ADDRESS");
    const seller = await walletFor(store, sellerRef);
    if (seller?.userId && !(await allow(store, "proposeSeller", seller.userId)))
      return ctx.reply("That seller has been named in many deals today. Please try again tomorrow.");
    if (!seller?.userId) return ctx.reply(`${sellerRef} needs to verify a wallet first: /wallet THEIR_ADDRESS. The seller has to be on Telegram so they can agree to the terms.`);
    const arb = await walletFor(store, arbRef);
    if (!arb) return ctx.reply(`${arbRef} needs to verify a wallet first, or use their wallet address instead.`);
    if (new Set([buyerWallet, seller.wallet, arb.wallet]).size !== 3) return ctx.reply("Buyer, seller and arbitrator must be three different wallets.");
    if (new Set([buyerId, seller.userId, arb.userId].filter(Boolean)).size !== [buyerId, seller.userId, arb.userId].filter(Boolean).length)
      return ctx.reply("Buyer, seller and arbitrator must be three different Telegram accounts.");

    const params = {
      buyer: buyerWallet,
      nonce: randomBytes(8).toString("hex"),
      chatId: String(ctx.chat.id),
      seller: seller.wallet,
      arbitrator: arb.wallet,
      arbFeeBps: Math.round(opts.arbFee * 100),
      fallbackBps: Math.round(opts.fallback * 100),
      windowDays: opts.window,
      token, amount, days, terms,
      dealId: BigInt("0x" + randomBytes(8).toString("hex")).toString(),
      expires: Math.floor(Date.now() / 1000) + LINK_TTL,
    };
    try { E.checkDealParams(params, tokens); } catch (e) { return ctx.reply(`Those deal values aren't valid (${e.message}).`); }
    const hash = E.toHex(E.termsHash(params));
    await store.set("p:" + hash, { ...params, buyerId, sellerId: seller.userId, arbId: arb.userId || null,
      createdAt: Date.now() });

    const t = tokens[token];
    const sellerNet = E.fromBaseUnits(E.previewSplit(E.toBaseUnits(amount, t.decimals), 0).seller, t.decimals);
    const B = await label(store, buyerId, buyerWallet), S = await label(store, seller.userId, seller.wallet), A = await label(store, arb.userId, arb.wallet);
    await ctx.reply(
      `<b>Proposed deal</b>
Buyer: ${B}
Seller: ${S}
Amount: <b>${esc(amount)} ${token}</b> (seller receives ${sellerNet} ${token} after the ${pct(E.FEE_BPS)} software fee)
Deliver within: ${days} day${days > 1 ? "s" : ""} of funding
After delivery: the buyer has 72h to release or dispute; after that the seller can claim
Terms: ${esc(terms)}

<b>If there's a dispute</b>
Arbitrator: ${A}, fee ${pct(params.arbFeeBps)}
If they don't decide within ${opts.window} days: ${pct(params.fallbackBps)} to buyer, ${pct(10000 - params.fallbackBps)} to seller
Either side can settle on an agreed split at any time.
${arb.userId ? "" : "\nThe arbitrator isn't on Tejime's bot: send them the arbitrator link below. They have to sign before the deal can be funded.\n"}
Check the full wallet addresses above. <b>Seller and arbitrator:</b> if these terms are right, open your link and sign them in your wallet. Signing doesn't move any funds. The program won't accept the deal without both signatures. The buyer must fund by ${date(params.expires)}.`,
      { parse_mode: "HTML", link_preview_options: { is_disabled: true }, reply_markup: signKeyboard(webUrl, params, null, null) }
    );
  });

  bot.command("myid", (ctx) => ctx.reply(`Your Telegram user ID is <code>${ctx.from.id}</code>.`, { parse_mode: "HTML" }));

  bot.command("status", async (ctx) => {
    if (!cfg.adminChatId || String(ctx.from.id) !== cfg.adminChatId) return; // operators only; silent for everyone else
    const h = await health(store);
    await ctx.reply([
      `<b>${h.ok ? "✅ Healthy" : "⚠️ Needs attention"}</b> (${cluster})`,
      `Last chain poll: ${h.lastPollAgeSec == null ? "never" : h.lastPollAgeSec + "s ago"}${h.pollFailuresInARow ? `, ${h.pollFailuresInARow} failed runs in a row` : ""}`,
      `Backlog lag: ${h.lagging ? "YES" : "no"} · Queued messages: ${h.outboxQueued}`,
      `Pending proposals: ${h.pendingDeals} · Open deals: ${h.openDeals}`,
      h.alertsLast24h.length ? "Alerts (24h):\n" + h.alertsLast24h.map((a) => `• ${new Date(a.at).toISOString().slice(11, 16)} UTC ${esc(a.kind)}`).join("\n") : "No alerts in 24h.",
    ].join("\n"), { parse_mode: "HTML" });
  });

  bot.command("forget", async (ctx) => {
    const uid = String(ctx.from.id);
    if (!(await allow(store, "forget", uid))) return ctx.reply("Please wait a bit before trying again.");
    const r = await forgetUser(store, uid);
    await ctx.reply(
      `Done. Deleted your verified wallet, your username record${r.pending ? ` and ${r.pending} unfunded deal proposal${r.pending > 1 ? "s" : ""}` : ""}.` +
      (r.open ? `\n\nYou're in ${r.open} open deal${r.open > 1 ? "s" : ""}. Those records are kept so the parties still get updates, and are deleted automatically when the deal settles.` : "") +
      `\n\nNot deletable: anything on the Solana blockchain, messages already in Telegram chats, and short-lived hosting logs and backups. If you use the bot again, your username is stored again.`);
  });

  bot.command("deal", async (ctx) => {
    try {
      const pda = new PublicKey(ctx.match.trim());
      const info = await conn.getAccountInfo(pda, "finalized");
      if (!info) return ctx.reply("No open deal at that address (it may already be settled).");
      let d;
      try { d = E.verifyDealAccount(info, pda, cfg.programId); }
      catch { return ctx.reply("⚠️ That address is not a genuine Tejime deal."); }
      const t = Object.entries(tokens).find(([, v]) => v.mint === d.mint.toBase58());
      await ctx.reply(
        `Deal <code>${short(pda.toBase58())}</code>: <b>${d.state}</b>
Amount: ${t ? E.fromBaseUnits(d.amount, t[1].decimals) + " " + t[0] : d.amount}
Deliver by: ${date(d.deliveryDeadline)}${d.reviewDeadline ? `\nReview ends: ${date(d.reviewDeadline)}` : ""}${d.state === "Disputed" ? `\nFallback split available after: ${date(d.disputeOpenedAt + d.arbitrationWindow)}` : ""}`,
        { parse_mode: "HTML", reply_markup: new InlineKeyboard().url("Open deal", dealLink(pda.toBase58())) }
      );
    } catch {
      await ctx.reply("Usage: /deal DEAL_ADDRESS");
    }
  });

  bot.catch((e) => console.error("bot", e.message));
  return bot;
}

export const COMMANDS = [
  { command: "escrow", description: "Start a deal: /escrow 500 USDC @seller 7 @arbitrator terms" },
  { command: "wallet", description: "Verify your Solana wallet" },
  { command: "deal", description: "Check a deal by address" },
  { command: "forget", description: "Delete what the bot stores about you" },
  { command: "myid", description: "Show your Telegram user ID" },
  { command: "help", description: "How it works" },
];

// ------------------------------------------------------------ chain events

const COMMITMENT = "finalized"; // announce only what can't be rolled back

/**
 * The deal account at `addr`, verified as genuine; null if it doesn't exist or
 * isn't genuine. RPC errors are thrown, so the caller retries instead of
 * mistaking a network failure for "no deal".
 */
async function chainDeal(conn, cfg, addr) {
  const info = await conn.getAccountInfo(new PublicKey(addr), COMMITMENT);
  if (!info) return null;
  try { return E.verifyDealAccount(info, addr, cfg.programId); } catch { return null; }
}

/** True if the deal's vault really holds at least the deal amount of the deal's mint. RPC errors throw. */
async function vaultFunded(conn, cfg, addr, d) {
  const vault = E.vaultPda(cfg.programId, new PublicKey(addr));
  const info = await conn.getAccountInfo(vault, COMMITMENT);
  try {
    const v = E.decodeTokenAccount(info);
    return v.mint.equals(d.mint) && v.owner.equals(new PublicKey(addr)) && v.amount >= d.amount;
  } catch { return false; }
}

// ------------------------------------------------------------ outbox
// A chat update that Telegram refuses (network error, rate limit, outage) is
// queued and retried on later polls instead of being lost.

const OUTBOX_MAX_TRIES = 30;          // about a day with the backoff below
const backoff = (tries) => Math.min(60 * 60, 60 * 2 ** Math.min(tries, 10)) * 1000;

/** Send now; if that fails, queue it. Never throws. */
export async function deliver(store, api, chatId, text, opts) {
  try {
    await api.sendMessage(chatId, text, opts);
  } catch (e) {
    console.error("send failed, queued:", e.message);
    await store.set(`ob:${Date.now()}:${randomBytes(4).toString("hex")}`, { chatId, text, opts, tries: 1, next: Date.now() + backoff(1) });
  }
}

/** Retry queued chat updates that are due. Returns how many were sent. */
export async function flushOutbox(store, api, nowMs = Date.now(), onDrop = null) {
  let sent = 0;
  for (const k of (await store.list("ob:")).sort()) {
    const m = await store.get(k);
    if (!m) continue;
    if (m.next > nowMs) continue;
    try {
      await api.sendMessage(m.chatId, m.text, m.opts);
      await store.del(k);
      sent++;
    } catch (e) {
      const blocked = e?.error_code === 403 || e?.error_code === 400; // bot removed, chat gone, bad request: won't recover
      if (blocked || m.tries + 1 >= OUTBOX_MAX_TRIES) {
        console.error("dropping queued message:", e.message);
        await store.del(k);
        if (onDrop) await onDrop(m, blocked ? `Telegram refused: ${e.message}` : "too many failures");
      } else {
        await store.set(k, { ...m, tries: m.tries + 1, next: nowMs + backoff(m.tries + 1) });
      }
    }
  }
  return sent;
}

/**
 * Turn one authenticated on-chain event into a chat update. `api` is bot.api.
 * Events come only from Tejime's own invocation frame (see parseEvents), and
 * every announcement is re-checked against the deal account itself.
 */
export async function onEvent(cfg, store, api, ev, sig, conn = new Connection(cfg.rpcUrl, COMMITMENT)) {
  const { tokens, webUrl, cluster } = cfg;
  const dealLink = (pda) => `${webUrl}/?deal=${pda}`;
  const tx = `<a href="https://solscan.io/tx/${sig}${cluster === "devnet" ? "?cluster=devnet" : ""}">tx</a>`;
  const post = async (chatId, text, url, btn) => {
    const opts = { parse_mode: "HTML", link_preview_options: { is_disabled: true } };
    if (url) opts.reply_markup = { inline_keyboard: [[{ text: btn, url }]] };
    await deliver(store, api, chatId, text, opts);
  };

  if (ev.name === "DealCreated") {
    const p = await store.get("p:" + ev.termsHash);
    if (!p) return;
    const t = tokens[p.token];
    const d = await chainDeal(conn, cfg, ev.deal);
    if (!d) return; // not (or no longer) a genuine open deal: say nothing
    const expectedDeadline = d.createdAt + p.days * 86400;
    // The program itself refuses a deal without both signed consents; these checks tie it to this chat's proposal.
    const ok = d.createdAt <= p.expires &&
      (await store.get("vw:" + p.sellerId)) === p.seller &&
      d.buyer.toBase58() === p.buyer && d.seller.toBase58() === p.seller && d.arbitrator.toBase58() === p.arbitrator &&
      d.mint.toBase58() === t.mint && d.amount === E.toBaseUnits(p.amount, t.decimals) &&
      d.arbitratorFeeBps === p.arbFeeBps && d.fallbackBuyerBps === p.fallbackBps && d.termsHash === ev.termsHash &&
      d.state === "Funded" &&
      d.deliveryDeadline === expectedDeadline &&
      d.reviewPeriod === E.DEFAULT_REVIEW_PERIOD && d.arbitrationWindow === p.windowDays * 86400 &&
      (await vaultFunded(conn, cfg, ev.deal, d));
    if (!ok) return post(p.chatId, `⚠️ A deal was funded with values that don't match the agreed terms (or from a different buyer wallet). Seller: don't deliver against it. ${tx}`);
    // (also covers: funded after the link expired, or before everyone agreed)
    await store.set("d:" + ev.deal, { chatId: p.chatId, buyerId: p.buyerId, sellerId: p.sellerId, arbId: p.arbId,
      buyer: d.buyer.toBase58(), seller: p.seller, arbitrator: p.arbitrator, token: p.token, sig });
    await post(p.chatId,
      `💳 <b>Funded.</b> ${esc(p.amount)} ${p.token} is held by the program. ${tx}
${await label(store, p.sellerId, p.seller)}: deliver by ${date(d.deliveryDeadline)}, then open the deal and mark it delivered.`,
      dealLink(ev.deal), "Open deal");
    await dropPending(store, "p:" + ev.termsHash);
    return;
  }

  const rec = await store.get("d:" + ev.deal);
  if (!rec) return;
  const t = tokens[rec.token];
  const fmt = (v) => `${E.fromBaseUnits(v, t.decimals)} ${rec.token}`;
  const B = await label(store, rec.buyerId, rec.buyer), S = await label(store, rec.sellerId, rec.seller);

  if (ev.name === "DealSettled") {
    // A settled deal's account is closed. If it still exists, this isn't a real settlement.
    if ((await conn.getAccountInfo(new PublicKey(ev.deal), COMMITMENT)) !== null) return;
    const parts = [];
    if (ev.toBuyer) parts.push(`buyer ${fmt(ev.toBuyer)}`);
    if (ev.toSeller) parts.push(`seller ${fmt(ev.toSeller)}`);
    if (ev.toArbitrator) parts.push(`arbitrator ${fmt(ev.toArbitrator)}`);
    if (ev.softwareFee) parts.push(`software fee ${fmt(ev.softwareFee)}`);
    const head = { released: "✅ Released", refunded: "↩️ Refunded", mutual: "🤝 Settled by agreement",
      arbitrated: "⚖️ Settled by arbitrator", fallback: "⏱️ Settled by fallback split" }[ev.kind];
    await post(rec.chatId, `<b>${head}.</b> ${parts.join(", ")}. Deal closed. ${tx}`);
    await store.del("d:" + ev.deal);
    return;
  }

  // Everything else: the deal must still exist, match what we tracked, and be in the state the event claims.
  const d = await chainDeal(conn, cfg, ev.deal);
  if (!d || d.buyer.toBase58() !== rec.buyer || d.seller.toBase58() !== rec.seller) return;

  if (ev.name === "DealAmended") {
    // Only announce the latest amendment, as the account now shows it.
    if (d.amendCount !== ev.amendCount || d.arbitrator.toBase58() !== ev.arbitrator) return;
    const swapped = ev.arbitrator !== rec.arbitrator;
    const oldArbId = rec.arbId;
    if (swapped) {
      rec.arbitrator = ev.arbitrator;
      rec.arbId = (await store.get("vwo:" + ev.arbitrator)) || null; // a verified bot user, if any
      await store.set("d:" + ev.deal, rec);
    }
    const what = { Funded: "Delivery deadline", Delivered: "Review window", Disputed: "Arbitrator's deadline" }[ev.state];
    const lines = [`🔧 <b>Deal changed</b> by agreement. ${tx}`];
    if (ev.extendBy) lines.push(`${what} is now ${date(ev.newDeadline)}.`);
    if (swapped) lines.push(`New arbitrator: ${await label(store, rec.arbId, rec.arbitrator)}. The previous arbitrator can no longer rule on this deal.`);
    if (swapped && oldArbId) await post(oldArbId, `ℹ️ You've been replaced as arbitrator on a deal, by agreement of the buyer and seller. You no longer need to act. ${tx}`);
    if (swapped && rec.arbId && d.state === "Disputed")
      await post(rec.arbId, `⚖️ You're now the arbitrator on a disputed deal. Decide before ${date(d.disputeOpenedAt + d.arbitrationWindow)}, or the agreed fallback split applies. ${tx}`, dealLink(ev.deal), "Review deal");
    return post(rec.chatId, lines.join("\n"), dealLink(ev.deal), "Open deal");
  }
  if (d.arbitrator.toBase58() !== rec.arbitrator) return;
  const proof = (h) => h && h !== "00".repeat(32)
    ? `\nEvidence fingerprint: <code>${h.slice(0, 16)}…</code>. Share the file itself here; anyone can check it matches on the deal page.` : "";

  switch (ev.name) {
    case "DealDelivered":
      if (d.state !== "Delivered" && d.state !== "Disputed") return;
      return post(rec.chatId,
        `📦 ${S} marked the deal <b>delivered</b>. ${tx}
${B}: release or open a dispute by ${date(d.reviewDeadline)}. If neither happens, the seller can claim after that.${proof(ev.evidenceHash)}`,
        dealLink(ev.deal), "Open deal");
    case "DisputeOpened": {
      if (d.state !== "Disputed") return;
      const fallbackAt = d.disputeOpenedAt + d.arbitrationWindow;
      const by = ev.opener === rec.buyer ? "buyer" : "seller";
      if (rec.arbId) {
        await post(rec.arbId, `⚖️ You were chosen as arbitrator. The ${by} opened a dispute. Decide before ${date(fallbackAt)}, or the agreed fallback split applies. ${tx}`,
          dealLink(ev.deal), "Review deal");
      }
      return post(rec.chatId,
        `⚠️ <b>Dispute opened</b> by the ${by}. ${tx}
${await label(store, rec.arbId, rec.arbitrator)} (the arbitrator you both chose) decides the split. If they don't by ${date(fallbackAt)}, either side can apply the agreed fallback.
You can still settle on your own split at any time from the deal page. Post evidence here.${proof(ev.evidenceHash)}`,
        dealLink(ev.deal), "Open deal");
    }
    case "SplitProposed": {
      const by = d.proposedBy.toBase58();
      if (by !== ev.proposedBy || d.proposedBuyerBps !== ev.buyerBps) return; // superseded or not real
      const byBuyer = by === rec.buyer;
      return post(rec.chatId,
        `🤝 ${byBuyer ? B : S} proposes a split: buyer ${pct(d.proposedBuyerBps)}, seller ${pct(10000 - d.proposedBuyerBps)}. ${byBuyer ? S : B}, open the deal to accept by ${date(d.proposedAt + E.PROPOSAL_TTL)}. The proposer can withdraw it until then.`,
        dealLink(ev.deal), "Open deal");
    }
    case "SplitRevoked": {
      if (d.proposedBy.toBase58() !== "11111111111111111111111111111111") return; // a new proposal replaced it
      return post(rec.chatId, `↩️ ${ev.by === rec.buyer ? B : S} withdrew their split proposal. ${tx}`);
    }
  }
}

/**
 * Check the program for finalized transactions since the last run and post
 * updates. Returns the number of transactions processed. Safe to run every
 * minute:
 *  - overlapping runs are skipped (lease);
 *  - every page since the cursor is read (up to MAX_PAGES; beyond that a lag
 *    alert is recorded and the newest pages wait for the next run);
 *  - a transaction the RPC can't return yet, or an RPC error while checking
 *    it, stops the run without moving the cursor, so it is retried;
 *  - a transaction that keeps failing is skipped after 5 tries with an alert,
 *    so one bad transaction can't stop all later updates;
 *  - each handled event is recorded (signature + event index), so a replay
 *    after a crash never posts the same update twice;
 *  - queued chat messages are retried first.
 */
export const MAX_PAGES = 25;
export async function pollChain(cfg, store, api, conn = new Connection(cfg.rpcUrl, COMMITMENT), nowMs = Date.now()) {
  const lease = await store.get("pollLease");
  if (lease && nowMs - lease < 50_000) return 0;
  await store.set("pollLease", nowMs);
  try {
    await flushOutbox(store, api, nowMs, (m, why) => alert(cfg, store, api, "message-dropped",
      `A chat update to ${m.chatId} was given up after ${m.tries} tries (${why}). First line: ${String(m.text).split("\n")[0].slice(0, 120)}`, nowMs));
    const cursor = await store.get("cursor");
    if (!cursor) {
      const first = await conn.getSignaturesForAddress(cfg.programId, { limit: 1 }, COMMITMENT);
      if (first.length) await store.set("cursor", first[0].signature); // first run: start from now
      await store.set("health:lastPoll", nowMs);
      return 0;
    }
    // Newest first, page by page, back to the cursor.
    const pages = [];
    let before, complete = false;
    for (let page = 0; page < MAX_PAGES; page++) {
      const batch = await conn.getSignaturesForAddress(cfg.programId, { until: cursor, limit: 1000, before }, COMMITMENT);
      pages.push(batch);
      if (batch.length < 1000) { complete = true; break; }
      before = batch[batch.length - 1].signature;
    }
    if (!complete) {
      // Too far behind to reach the cursor in one run. Process nothing out of
      // order: record the lag so an operator sees it, and catch up next run.
      await store.set("alert:lag", { at: nowMs, cursor });
      await alert(cfg, store, api, "poll-lag", `More than ${MAX_PAGES * 1000} transactions since the last processed one. Updates are paused until the backlog is handled.`, nowMs);
      return 0;
    }
    await store.del("alert:lag");
    let n = 0;
    for (const s of pages.flat().reverse()) { // oldest first
      if (!s.err) {
        try {
          const tx = await conn.getTransaction(s.signature, { commitment: COMMITMENT, maxSupportedTransactionVersion: 0 });
          if (!tx) break; // not available yet: retry from here next run
          if (!tx.meta?.err) {
            const events = E.parseEvents(tx.meta?.logMessages, cfg.programId);
            for (let i = 0; i < events.length; i++) {
              // Idempotency: if a run crashed after handling this event but before
              // moving the cursor, the replay skips it instead of posting twice.
              const done = `ev:${s.signature}:${i}`;
              if (await store.get(done)) continue;
              await onEvent(cfg, store, api, events[i], s.signature, conn);
              await store.set(done, nowMs);
            }
          }
          if (await store.get("retry:" + s.signature)) await store.del("retry:" + s.signature);
        } catch (e) {
          const key = "retry:" + s.signature;
          const tries = ((await store.get(key)) || 0) + 1;
          if (tries < 5) {
            await store.set(key, tries);
            console.error(`tx ${s.signature} failed (try ${tries}), retrying next run:`, e.message);
            break;
          }
          await store.set("alert:skipped:" + s.signature, { at: nowMs, error: String(e.message).slice(0, 300) });
          await alert(cfg, store, api, "tx-skipped", `Transaction ${s.signature} failed 5 times and was skipped, so its chat update wasn't posted. Error: ${String(e.message).slice(0, 200)}`, nowMs);
          await store.del(key);
        }
      }
      await store.set("cursor", s.signature); // advance after each, so a crash never replays
      n++;
    }
    await store.set("health:lastPoll", nowMs);
    return n;
  } finally {
    await store.del("pollLease");
  }
}

/** Point Telegram at the webhook (once per URL) and set the command menu. */
export async function ensureWebhook(cfg, store, api, { check = false } = {}) {
  const url = `${cfg.webUrl}/api/telegram`;
  const secret = webhookSecret(cfg.token);
  // Re-register whenever the URL, the token (via its secret) or the command list changes,
  // and (when asked, e.g. hourly) if Telegram's own record has drifted.
  const fp = createHash("sha256").update(JSON.stringify([url, secret, COMMANDS])).digest("hex");
  let stale = (await store.get("webhook")) !== fp;
  if (!stale && check) stale = (await api.getWebhookInfo()).url !== url;
  if (!stale) return false;
  await api.setWebhook(url, { secret_token: secret, allowed_updates: ["message", "callback_query"] });
  await api.setMyCommands(COMMANDS);
  await store.set("webhook", fp);
  return true;
}

/**
 * Delete what Tejime stores about a Telegram user: their verified wallet,
 * username mapping, last-seen record, pending wallet proofs and any unfunded
 * deal proposals they're part of. Open deals are kept until they settle.
 */
export async function forgetUser(store, uid) {
  const wallet = await store.get("vw:" + uid);
  if (wallet) {
    await store.del("vw:" + uid);
    if ((await store.get("vwo:" + wallet)) === uid) await store.del("vwo:" + wallet);
  }
  const name = await store.get("un:" + uid);
  if (name) {
    await store.del("un:" + uid);
    if ((await store.get("u:" + name)) === uid) await store.del("u:" + name);
  }
  await store.del("seen:" + uid);
  for (const k of await store.list("v:")) if ((await store.get(k))?.userId === uid) await store.del(k);
  let pending = 0, open = 0;
  for (const k of await store.list("p:")) {
    const p = await store.get(k);
    if (p && [p.buyerId, p.sellerId, p.arbId].includes(uid)) { await dropPending(store, k); pending++; }
  }
  for (const k of await store.list("d:")) {
    const d = await store.get(k);
    if (d && [d.buyerId, d.sellerId, d.arbId].includes(uid)) open++;
  }
  return { pending, open };
}

/**
 * Hourly retention: expired deal links and wallet proofs, rate-limit history,
 * verified wallets of users inactive for a year, and open-deal records whose
 * deal account no longer exists (settled while the bot wasn't watching).
 */
export async function cleanupPending(store, conn = null, nowMs = Date.now()) {
  const nowSec = Math.floor(nowMs / 1000);
  for (const k of await store.list("p:")) {
    const p = await store.get(k);
    if (!p || (p.expires ?? 0) < nowSec || p.createdAt < nowMs - 7 * 864e5) await dropPending(store, k);
  }
  for (const pre of ["cs:", "ann:"]) {   // consent records whose proposal is gone
    for (const k of await store.list(pre)) if (!(await store.get("p:" + k.split(":")[1]))) await store.del(k);
  }
  for (const k of await store.list("v:")) {
    const v = await store.get(k);
    if (!v || v.expires < nowSec) await store.del(k);
  }
  for (const pre of ["alertlog:", "alertsent:"]) {
    for (const k of await store.list(pre)) {
      const at = await store.get(k);
      const t = typeof at === "number" ? at : at?.at;
      if (!t || t < nowMs - 7 * 864e5) await store.del(k);
    }
  }
  for (const k of await store.list("amann:")) {
    const at = await store.get(k);
    if (typeof at !== "number" || at < nowMs - 30 * 864e5) await store.del(k);
  }
  for (const k of await store.list("ev:")) {
    const at = await store.get(k);
    if (typeof at !== "number" || at < nowMs - 7 * 864e5) await store.del(k);
  }
  for (const k of await store.list("rl:")) {
    const hits = await store.get(k);
    if (!Array.isArray(hits) || !hits.some((t) => t > nowMs - 2 * 864e5)) await store.del(k);
  }
  const today = Math.floor(nowMs / 864e5);
  for (const k of await store.list("vw:")) {
    const uid = k.slice(3);
    const seen = await store.get("seen:" + uid);
    if (seen == null || today - seen > INACTIVE_TTL / 86400) await forgetUser(store, uid);
  }
  if (conn) {
    for (const k of await store.list("d:")) {
      const ok = await conn.getAccountInfo(new PublicKey(k.slice(2)), "finalized").catch(() => undefined);
      if (ok === null) await store.del(k); // account closed: the deal settled
    }
  }
}
