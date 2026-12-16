import { Connection, PublicKey, Transaction, ComputeBudgetProgram } from "@solana/web3.js";
import * as E from "./escrow-client.js";
import { ed25519 } from "@noble/curves/ed25519";
import { sha256 } from "@noble/hashes/sha256";
import { CONFIG } from "./config.js";

const conn = new Connection(CONFIG.rpc, "confirmed");
const programId = new PublicKey(CONFIG.programId);
const feeWallet = new PublicKey(CONFIG.feeWallet);
const tokens = E.TOKENS[CONFIG.cluster];
let q = new URLSearchParams(location.search);
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const short = (a) => { a = a.toString(); return a.slice(0, 4) + "…" + a.slice(-4); };
const when = (ts) => new Date(ts * 1000).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
const now = () => Math.floor(Date.now() / 1000);
const pct = (bps) => `${bps / 100}%`;
const explorer = (sig) => `https://solscan.io/tx/${sig}${CONFIG.cluster === "devnet" ? "?cluster=devnet" : ""}`;

document.title = $("title").textContent = CONFIG.brand;

let wallet = null;
let me = null;

// ----------------------------------------------------------------- wallet

let createParam = null;
let consentSigs = null; // the seller's and arbitrator's consent signatures from the funding link // funding-link terms, kept in memory once removed from the address bar
const provider = () =>
  window.phantom?.solana || window.solflare || window.backpack?.solana || window.solana || null;

function renderWallet() {
  const el = $("wallet");
  const p = provider();
  if (!p) {
    // The wallet app needs the full link, including deal terms the address bar no longer shows.
    const url = encodeURIComponent(createParam
      ? `${location.origin}${location.pathname}?a=create&p=${createParam}&s=${consentSigs?.s || ""}&g=${consentSigs?.g || ""}`
      : location.href);
    const ref = encodeURIComponent(location.origin);
    el.innerHTML = `<div>No Solana wallet in this browser. Open this page inside your wallet app:</div>
      <button id="ph">Open in Phantom</button>
      <button id="sf" class="secondary">Open in Solflare</button>`;
    $("ph").onclick = () => (location.href = `https://phantom.app/ul/browse/${url}?ref=${ref}`);
    $("sf").onclick = () => (location.href = `https://solflare.com/ul/v1/browse/${url}?ref=${ref}`);
    return;
  }
  if (!me) {
    el.innerHTML = `<button id="connect">Connect wallet</button>`;
    $("connect").onclick = () => connect(false);
  } else {
    el.innerHTML = `<div class="row"><span>Connected</span><span class="mono">${short(me)}</span></div>`;
  }
}

async function connect(silent) {
  const p = provider();
  if (!p) return;
  try {
    const r = await p.connect(silent ? { onlyIfTrusted: true } : undefined);
    wallet = p;
    me = new PublicKey((r?.publicKey || p.publicKey).toString());
    if (!p._dealBound) {
      p._dealBound = true;
      p.on?.("accountChanged", (pk) => { me = pk ? new PublicKey(pk.toString()) : null; route(); });
    }
  } catch (e) {
    if (!silent) flash("err", esc(e.message || "Wallet connection was cancelled."));
  }
  route();
}

async function send(ixs) {
  const tx = new Transaction()
    .add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 20_000 }))
    .add(...ixs);
  tx.feePayer = me;
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash();
  tx.recentBlockhash = blockhash;
  let sig;
  if (wallet.signAndSendTransaction) {
    const r = await wallet.signAndSendTransaction(tx);
    sig = r.signature || r;
  } else {
    const signed = await wallet.signTransaction(tx);
    sig = await conn.sendRawTransaction(signed.serialize());
  }
  const c = await conn.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, "confirmed");
  if (c.value.err) throw new Error("Transaction failed: " + JSON.stringify(c.value.err));
  return sig;
}

function flash(kind, html) {
  let el = $("flash");
  if (!el) { el = document.createElement("div"); el.id = "flash"; $("app").append(el); }
  el.className = "msg " + kind;
  el.innerHTML = html;
}

async function run(btn, fn) {
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Waiting for wallet…";
  try {
    const sig = await fn();
    flash("ok", `Done. <a href="${explorer(sig)}" target="_blank">View transaction</a>.`);
    setTimeout(route, 1500);
  } catch (e) {
    console.error(e);
    flash("err", esc(friendly(e)));
    btn.disabled = false;
    btn.textContent = label;
  }
}

const ERRORS = [
  "Arbitrator fee is above 10%", "Amount must be above zero", "Buyer and seller must be different wallets",
  "The arbitrator must be a third wallet", "The delivery deadline must be in the future", "Bad review period",
  "Bad arbitration window", "Tokens with transfer fees aren't supported", "This wallet isn't allowed to do that",
  "The deal isn't in the right state for this", "The delivery deadline has passed",
  "The delivery deadline hasn't passed yet", "The review window is closed", "The review window is still open",
  "The arbitrator's window is still open", "Bad split", "There's no proposal from the other side",
  "The proposal just changed. Reload and check it", "Vault is short", "Math overflow",
  "Only USDC and SOL are supported",
];
function friendly(e) {
  const m = String(e?.message || e);
  if (/reject|cancel|denied/i.test(m)) return "Cancelled in wallet.";
  if (/insufficient|0x1\b/i.test(m)) return "Not enough balance (or not enough SOL for network fees).";
  const code = m.match(/custom program error: (0x[0-9a-f]+)/i);
  if (code) {
    const i = parseInt(code[1], 16) - 6000;
    if (ERRORS[i]) return ERRORS[i] + ".";
  }
  return m;
}

// -------------------------------------------------------- shared helpers

function tokenFor(mint) {
  const e = Object.entries(tokens).find(([, v]) => v.mint === mint.toString());
  return e ? { symbol: e[0], ...e[1] } : { symbol: "tokens", decimals: 0, mint: mint.toString() };
}

async function tokenBalance(owner, mint) {
  try {
    const r = await conn.getTokenAccountBalance(E.ata(owner, new PublicKey(mint)));
    return BigInt(r.value.amount);
  } catch { return 0n; }
}

// ------------------------------------------------------------ create view

function decodeParams(s) {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}

/** The terms everyone sees before signing or funding: who, what, fees, and what happens if someone disappears. */
function termsCards(p) {
  const t = tokens[p.token];
  const amount = E.toBaseUnits(p.amount, t.decimals);
  const sellerGets = E.fromBaseUnits(E.previewSplit(amount, 0).seller, t.decimals);
  const arbFee = E.fromBaseUnits(E.previewSplit(amount, 0, p.arbFeeBps).arbitrator, t.decimals);
  return `
    <div class="card">
      <div class="sub" style="margin:0">Deal</div>
      <div class="big">${esc(p.amount)} ${p.token}</div>
      <div class="row"><span>Buyer</span><span class="mono addr">${esc(p.buyer)}</span></div>
      <div class="row"><span>Seller</span><span class="mono addr">${esc(p.seller)}</span></div>
      <div class="row"><span>Arbitrator</span><span class="mono addr">${esc(p.arbitrator)}</span></div>
      <div class="row"><span>Terms</span><span>${esc(p.terms)}</span></div>
      <div class="row"><span>Deliver within</span><span>${p.days} day${p.days > 1 ? "s" : ""} of funding</span></div>
    </div>
    <div class="card">
      <div class="sub" style="margin:0">Money</div>
      <div class="row"><span>Seller receives on release</span><span>${sellerGets} ${p.token} (${pct(E.FEE_BPS)} software fee)</span></div>
      <div class="row"><span>Arbitrator fee if they rule</span><span>${arbFee} ${p.token} (${pct(p.arbFeeBps)}), whatever they decide</span></div>
      <div class="row"><span>Refunds</span><span>No software fee</span></div>
    </div>
    <div class="card">
      <div class="sub" style="margin:0">If someone disappears</div>
      <div class="row"><span>Seller never delivers</span><span>After ${p.days}d anyone can refund the buyer in full</span></div>
      <div class="row"><span>Buyer goes silent after delivery</span><span>After 72h anyone can pay the seller</span></div>
      <div class="row"><span>Arbitrator doesn't rule in ${p.windowDays}d</span><span>${pct(p.fallbackBps)} buyer / ${pct(10000 - p.fallbackBps)} seller</span></div>
      <div class="row"><span>Any time</span><span>Buyer and seller can agree their own split</span></div>
      <div class="row"><span>Who holds the funds</span><span>The program's vault; only these rules move them</span></div>
    </div>`;
}

/** Verify a consent signature exactly as the program will. */
function consentOk(p, role, sig) {
  try {
    const digest = E.consentDigest(E.consentTermsFor(programId, p, tokens));
    const msg = new TextEncoder().encode(E.consentMessage(role, digest, p.expires));
    return ed25519.verify(sig, msg, new PublicKey(role === "seller" ? p.seller : p.arbitrator).toBytes());
  } catch { return false; }
}
const b64u = (s) => Uint8Array.from(atob((s || "").replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

// ------------------------------------------------------------ consent

async function renderConsent() {
  const role = q.get("r") === "s" ? "seller" : q.get("r") === "a" ? "arbitrator" : null;
  let p;
  try { p = E.checkDealParams(decodeParams(q.get("p")), tokens); if (!role) throw 0; }
  catch { $("app").innerHTML = `<div class="msg err">This link is broken or was altered. Ask the bot for a new one.</div>`; return; }
  if (p.expires < now()) { $("app").innerHTML = `<div class="msg err">This deal proposal expired on ${esc(when(p.expires))}.</div>`; return; }
  const wallet58 = role === "seller" ? p.seller : p.arbitrator;
  const digest = E.consentDigest(E.consentTermsFor(programId, p, tokens));
  const message = E.consentMessage(role, digest, p.expires);
  $("app").innerHTML = `
    <div class="msg">You're asked to agree to this deal as the <b>${role}</b>. Read it all. Your signature is checked by the program, which won't accept the deal without it.</div>
    ${termsCards(p)}
    ${role === "arbitrator" ? `<div class="card"><div class="note">As arbitrator you'd decide a split if the buyer or seller opens a dispute, within ${p.windowDays} days. Your fee comes from the deal. You're chosen by the parties; Tejime doesn't appoint or pay you.</div></div>` : ""}
    <div class="card" id="act"></div>`;
  const act = $("act");
  if (!me) { act.innerHTML = `<div class="note">Connect the ${role}'s wallet, <span class="mono">${esc(wallet58)}</span>.</div>`; return; }
  if (me.toBase58() !== wallet58) {
    act.innerHTML = `<div class="msg err">Only the ${role}'s wallet can sign this: <span class="mono">${esc(wallet58)}</span>. You're connected as <span class="mono">${esc(me.toBase58())}</span>.</div>`;
    return;
  }
  if (!wallet.signMessage) { act.innerHTML = `<div class="msg err">This wallet can't sign messages. Try Phantom or Solflare.</div>`; return; }
  act.innerHTML = `<div class="note">Your wallet will show this text. The digest is a fingerprint of every term above; changing any of them changes it. Signing moves no funds and is valid until ${esc(when(p.expires))}.</div>
    <pre class="mono" style="white-space:pre-wrap;font-size:12px">${esc(message)}</pre>
    <button id="sign">✍️ Sign as ${role}</button>`;
  $("sign").onclick = async (ev) => {
    ev.target.disabled = true;
    try {
      const r = await wallet.signMessage(new TextEncoder().encode(message), "utf8");
      const sig = new Uint8Array(r?.signature || r);
      if (!consentOk(p, role, sig)) throw new Error("Your wallet returned a signature that doesn't match. Nothing was sent.");
      const res = await fetch("/api/consent", { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ h: E.toHex(E.termsHash(p)), r: role[0], sig: btoa(String.fromCharCode(...sig)) }) });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(out.error || "Couldn't record the signature.");
      act.innerHTML = `<div class="msg ok">✅ Signed. ${out.done ? "Both parties have signed; the buyer can fund now." : "Waiting for the other party."} You can go back to Telegram.</div>`;
    } catch (e) { ev.target.disabled = false; flash("err", esc(e.message || "Signing was cancelled.")); }
  };
}

async function renderCreate() {
  // The link carries the deal terms. Keep them out of browser history and
  // address-bar sharing once loaded; re-renders use the in-memory copy.
  createParam = createParam || q.get("p");
  consentSigs = consentSigs || { s: q.get("s"), g: q.get("g") };
  if (q.get("p")) history.replaceState(null, "", location.pathname + "?a=create");
  let p;
  try {
    p = E.checkDealParams(decodeParams(createParam), tokens);
  } catch {
    $("app").innerHTML = `<div class="msg err">This deal link is broken or was altered. Ask the bot for a new one.</div>`;
    return;
  }
  if (p.expires < now()) {
    $("app").innerHTML = `<div class="msg err">This deal link expired on ${esc(when(p.expires))}. Ask the buyer to start a new deal in Telegram.</div>`;
    return;
  }
  const t = tokens[p.token];
  const amount = E.toBaseUnits(p.amount, t.decimals);
  const sellerSig = b64u(consentSigs.s), arbSig = b64u(consentSigs.g);
  if (!consentOk(p, "seller", sellerSig) || !consentOk(p, "arbitrator", arbSig)) {
    $("app").innerHTML = `<div class="msg err">This funding link doesn't carry valid signatures from both the seller and the arbitrator. Ask the bot for the link it posts once both have signed.</div>`;
    return;
  }
  const terms = E.consentTermsFor(programId, p, tokens);
  const deal = terms.deal;
  const existing = me ? await conn.getAccountInfo(deal) : null;

  $("app").innerHTML = `
    <div class="msg ok">✍️ The seller and the arbitrator have both signed these exact terms in their wallets. Fund by ${esc(when(p.expires))}.</div>
    ${termsCards(p)}
    <div class="card" id="act"></div>`;

  const act = $("act");
  if (!me) { act.innerHTML = `<div class="note">Connect the buyer's wallet to continue.</div>`; return; }
  if (existing) {
    act.innerHTML = `<div class="msg ok">This deal is already funded.</div><button id="go">Open deal</button>`;
    $("go").onclick = () => { history.replaceState(null, "", `?deal=${deal.toBase58()}`); route(); };
    return;
  }
  if (me.toBase58() !== p.buyer) {
    act.innerHTML = `<div class="msg err">This link can only be funded from the buyer's verified wallet, <span class="mono">${esc(p.buyer)}</span>. You're connected as <span class="mono">${esc(me.toBase58())}</span>.</div>`;
    return;
  }
  act.innerHTML = `<button id="fund">💳 Fund ${esc(p.amount)} ${p.token}</button>
    <div class="note">Your wallet shows the exact amount before you approve.${p.token === "SOL" ? " SOL is wrapped automatically." : ""}</div>`;

  $("fund").onclick = (ev) => run(ev.target, async () => {
    if (p.token === "SOL") {
      if (BigInt(await conn.getBalance(me)) < amount + 10_000_000n)
        throw new Error("Not enough SOL (you also need ~0.01 SOL for fees and account rent).");
    } else if ((await tokenBalance(me, t.mint)) < amount) {
      throw new Error(`Not enough ${p.token} in this wallet.`);
    }
    const { ix, deal: dealAddr } = E.createDealIx(programId, {
      buyer: me, seller: new PublicKey(p.seller), arbitrator: new PublicKey(p.arbitrator),
      mint: new PublicKey(t.mint), dealId: BigInt(p.dealId), amount,
      deliveryPeriod: terms.deliveryPeriod, reviewPeriod: terms.reviewPeriod,
      arbitrationWindow: terms.arbitrationWindow, arbitratorFeeBps: p.arbFeeBps,
      fallbackBuyerBps: p.fallbackBps, termsHash: terms.termsHash, consentExpires: p.expires,
    });
    const consent = E.consentIxs(E.consentDigest(terms), p.expires,
      { seller: p.seller, sellerSig, arbitrator: p.arbitrator, arbitratorSig: arbSig });
    // Wrapping SOL goes in its own transaction: with both signatures the deal
    // transaction is close to Solana's size limit.
    if (p.token === "SOL") {
      const have = await tokenBalance(me, t.mint);
      if (have < amount) await send(E.wrapSolIxs(me, amount - have));
    }
    const sig = await send([...consent, ix]);
    history.replaceState(null, "", `?deal=${dealAddr.toBase58()}`);
    return sig;
  });
}

// -------------------------------------------------------------- deal view

function splitSlider(id, d, fmt, arbFee) {
  return {
    html: `<input type="range" id="${id}" min="0" max="100" step="5" value="50"><div id="${id}-p" class="note"></div>`,
    bind() {
      const upd = () => {
        const bps = Number($(id).value) * 100;
        const s = E.previewSplit(d.amount, bps, arbFee);
        $(id + "-p").innerHTML = `Buyer <b>${fmt(s.buyer)}</b> · Seller <b>${fmt(s.seller)}</b>` +
          (s.arbitrator ? ` · Arbitrator ${fmt(s.arbitrator)}` : "") + ` · Software fee ${fmt(s.fee)}`;
      };
      $(id).oninput = upd; upd();
    },
    bps: () => Number($(id).value) * 100,
  };
}

/** For an open deal: what happens next, when, and who can make it happen, using its real dates. */
function whatHappensNext(d, fmt, sellerNet, n, fallbackAt) {
  const rows = [];
  const due = (t) => (n > t ? `since ${when(t)}` : `from ${when(t)}`);
  if (d.state === "Funded") {
    rows.push(["Seller delivers", `The seller marks it delivered by ${when(d.deliveryDeadline)}. Then the buyer has ${d.reviewPeriod / 3600}h to release or dispute.`]);
    rows.push(["Seller never delivers", `Anyone can refund the buyer ${fmt(d.amount)} in full, no fee, ${due(d.deliveryDeadline)}.`]);
    rows.push(["Seller wants out", "The seller can cancel and refund the buyer in full at any time before a dispute."]);
  } else if (d.state === "Delivered") {
    rows.push(["Buyer is happy", `The buyer releases ${fmt(sellerNet)} to the seller.`]);
    rows.push(["Buyer goes silent", `Anyone can pay the seller ${fmt(sellerNet)} ${due(d.reviewDeadline)}.`]);
    rows.push(["Buyer disputes", `Only until ${when(d.reviewDeadline)}. Then the arbitrator decides, within ${Math.round(d.arbitrationWindow / 86400)} days.`]);
  } else if (d.state === "Disputed") {
    rows.push(["Arbitrator rules", `Any split, until ${when(fallbackAt)}. Their ${pct(d.arbitratorFeeBps)} fee is the same whatever they decide.`]);
    rows.push(["Arbitrator never rules", `Anyone can apply the agreed fallback, ${pct(d.fallbackBuyerBps)} to the buyer and ${pct(10000 - d.fallbackBuyerBps)} to the seller, ${due(fallbackAt + 1)}. No arbitrator fee.`]);
  }
  rows.push(["Any time", "Buyer and seller can agree their own split; one proposes, the other accepts. Together they can also push back the current deadline or replace the arbitrator."]);
  return `<div class="card">
      <div class="sub" style="margin:0">What happens next</div>
      ${rows.map(([k, v]) => `<div class="row"><span>${k}</span><span>${v}</span></div>`).join("")}
      <div class="note">The funds are in this deal's vault, controlled only by the program's rules. The seller and the arbitrator both signed these terms before funding: the program refuses a deal without both signatures. <a href="./?a=program">Verify the program</a></div>
      ${tokenFor(d.mint).symbol === "USDC" ? `<div class="note">USDC's issuer, Circle, can freeze any USDC account. If it ever froze this vault, no one (including the program) could move the funds until Circle unfroze it. SOL deals don't carry this risk.</div>` : ""}
    </div>`;
}

async function renderDeal() {
  let addr;
  try { addr = new PublicKey(q.get("deal")); } catch {
    $("app").innerHTML = `<div class="msg err">Bad deal link.</div>`; return;
  }
  const info = await conn.getAccountInfo(addr);
  if (!info) {
    $("app").innerHTML = `<div class="card">This deal is closed: it has been settled. Check the Telegram chat for the result.</div>${await unwrapBox()}`;
    bindUnwrap();
    return;
  }
  let d;
  try { d = E.verifyDealAccount(info, addr, programId); } catch {
    $("app").innerHTML = `<div class="msg err">That address isn't a genuine Tejime deal.</div>`; return;
  }
  const t = tokenFor(d.mint);
  const fmt = (v) => `${E.fromBaseUnits(v, t.decimals)} ${t.symbol}`;
  const sellerNet = E.previewSplit(d.amount, 0).seller;
  const isBuyer = !!me?.equals(d.buyer), isSeller = !!me?.equals(d.seller), isArb = !!me?.equals(d.arbitrator);
  const isParty = isBuyer || isSeller;
  const n = now();
  const fallbackAt = d.disputeOpenedAt + d.arbitrationWindow;
  const hasProposal = !d.proposedBy.equals(PublicKey.default);
  const proposalExpiresAt = d.proposedAt + E.PROPOSAL_TTL;
  const proposalLive = hasProposal && n <= proposalExpiresAt;
  const proposalFromOther = proposalLive && isParty && !d.proposedBy.equals(me);
  const myProposal = hasProposal && isParty && d.proposedBy.equals(me);

  $("app").innerHTML = `
    <div class="card">
      <div style="display:flex;justify-content:space-between;align-items:center">
        <div class="big">${fmt(d.amount)}</div><span class="pill ${d.state}">${d.state}</span>
      </div>
      <div class="row"><span>Buyer</span><span class="mono addr">${d.buyer.toBase58()}${isBuyer ? " (you)" : ""}</span></div>
      <div class="row"><span>Seller</span><span class="mono addr">${d.seller.toBase58()}${isSeller ? " (you)" : ""}</span></div>
      <div class="row"><span>Deliver by</span><span>${when(d.deliveryDeadline)}</span></div>
      ${d.state === "Delivered" ? `<div class="row"><span>Review ends</span><span>${when(d.reviewDeadline)}</span></div>` : ""}
      <div class="row"><span>Seller receives</span><span>${fmt(sellerNet)} (${pct(E.FEE_BPS)} software fee)</span></div>
    </div>
    <div class="card">
      <div class="row"><span>Arbitrator</span><span class="mono addr">${d.arbitrator.toBase58()}${isArb ? " (you)" : ""}</span></div>
      <div class="row"><span>Arbitrator fee</span><span>${pct(d.arbitratorFeeBps)} of the deal, taken from any ruling</span></div>
      <div class="row"><span>Fallback split</span><span>${pct(d.fallbackBuyerBps)} buyer / ${pct(10000 - d.fallbackBuyerBps)} seller</span></div>
      ${d.state === "Disputed" ? `<div class="row"><span>Arbitrator can rule until</span><span>${when(fallbackAt)}</span></div>` : ""}
      ${d.amendCount ? `<div class="row"><span>Changed by agreement</span><span>${d.amendCount} time${d.amendCount > 1 ? "s" : ""}</span></div>` : ""}
      ${hasProposal ? `<div class="row"><span>Proposed split</span><span>${pct(d.proposedBuyerBps)} buyer / ${pct(10000 - d.proposedBuyerBps)} seller, by the ${d.proposedBy.equals(d.buyer) ? "buyer" : "seller"}, ${proposalLive ? "open until " + when(proposalExpiresAt) : "expired"}</span></div>` : ""}
    </div>
    ${evidenceCard(d)}
    ${whatHappensNext(d, fmt, sellerNet, n, fallbackAt)}
    <div class="card" id="act"></div>
    ${(isBuyer || isSeller) ? amendCard(d) : ""}
    ${await unwrapBox()}`;
  bindUnwrap();
  bindEvidence(d);
  if (isBuyer || isSeller) bindAmend(d, addr);

  const act = $("act");
  if (!me) { act.innerHTML = `<div class="note">Connect your wallet to take action.</div>`; return; }

  const sol = t.symbol === "SOL";
  const settle = (name, unwrap, bps) => {
    const ixs = E.settleIxs(programId, feeWallet, name, me, addr, d, bps);
    if (sol && unwrap) ixs.push(E.unwrapSolIx(me));
    return send(ixs);
  };

  // Payouts whose destination is already fixed can be triggered by anyone.
  const crank = [];
  if (d.state === "Delivered" && n > d.reviewDeadline) crank.push(["claim", `💰 Pay the seller ${fmt(sellerNet)}`, "The review window passed with no dispute.", "claim_after_review", isSeller]);
  if (d.state === "Funded" && n > d.deliveryDeadline) crank.push(["refund", `↩️ Refund the buyer ${fmt(d.amount)}`, "The seller missed the delivery deadline. Full refund, no fee.", "refund_after_deadline", isBuyer]);
  if (d.state === "Disputed" && n > fallbackAt) crank.push(["fallback", `⏱️ Apply fallback split (${pct(d.fallbackBuyerBps)} to buyer)`, "The arbitrator didn't decide in time.", "fallback_settle", isParty]);
  const bindCrank = () => crank.forEach(([id, , , ix, unwrap]) => { const b = $(id); if (b) b.onclick = (ev) => run(ev.target, () => settle(ix, unwrap)); });

  if (!isParty && !isArb) {
    act.innerHTML = crank.length
      ? crank.map(([id, label, note]) => `<button id="${id}">${label}</button><div class="note">${note} Anyone can trigger this; the money only goes where the deal says.</div>`).join("")
      : `<div class="note">This wallet isn't the buyer, seller or arbitrator on this deal.</div>`;
    bindCrank();
    return;
  }

  // Arbitrator view
  if (isArb) {
    if (d.state !== "Disputed") {
      act.innerHTML = `<div class="note">You're the arbitrator. Nothing to decide unless a dispute is opened.</div>`;
      return;
    }
    if (n > fallbackAt) {
      act.innerHTML = `<div class="note">Your window to decide closed ${when(fallbackAt)}. Only the agreed fallback split can settle this deal now.</div>` +
        crank.map(([id, label]) => `<button id="${id}" class="secondary">${label}</button>`).join("");
      bindCrank();
      return;
    }
    const sl = splitSlider("arb", d, fmt, d.arbitratorFeeBps);
    act.innerHTML = `<b>Decide the split</b><div class="note">Choose the buyer's share of what's left after your ${pct(d.arbitratorFeeBps)} fee. Your fee is the same whatever you decide. Decide by ${when(fallbackAt)}.</div>
      ${sl.html}<button id="resolve">⚖️ Resolve dispute</button>`;
    sl.bind();
    $("resolve").onclick = (ev) => {
      const bps = sl.bps();
      if (!confirm(`Resolve: ${bps / 100}% to the buyer? This is final.`)) return;
      run(ev.target, () => send(E.resolveIxs(programId, feeWallet, me, addr, d, bps)));
    };
    return;
  }

  // Buyer / seller view
  const parts = [];
  const btn = (id, label, cls = "", note = "") => parts.push(`<button id="${id}" class="${cls}">${label}</button>${note ? `<div class="note">${note}</div>` : ""}`);

  if (proposalFromOther) {
    const s = E.previewSplit(d.amount, d.proposedBuyerBps);
    btn("accept", `🤝 Accept split: buyer ${fmt(s.buyer)}, seller ${fmt(s.seller)}`, "", `Settles the deal right away. Open until ${when(proposalExpiresAt)}.`);
  }
  if (myProposal) btn("revoke", "Withdraw my split proposal", "secondary");
  if (isBuyer && d.state !== "Disputed") btn("release", `✅ Release ${fmt(sellerNet)} to seller`, "", "Only release once you've received what you paid for. This can't be undone.");
  if (isSeller && d.state === "Funded" && n <= d.deliveryDeadline) {
    btn("deliver", "📦 Mark as delivered", "", `Starts the buyer's ${d.reviewPeriod / 3600}h review window.`);
    parts.push(fileField("proof-deliver", "Optional: attach proof of delivery (a file, screenshot or export). Only its fingerprint goes on-chain; the file never leaves your device. Share the file itself in the chat."));
  }
  for (const [id, label, note] of crank) btn(id, label, "", note);
  if (d.state === "Delivered" && n <= d.reviewDeadline) {
    btn("dispute", "⚠️ Open a dispute", "danger", `Sends the decision to the arbitrator you both chose. Their ${pct(d.arbitratorFeeBps)} fee comes out of the deal whatever they decide. You can still agree on a split yourselves.`);
    parts.push(fileField("proof-dispute", "Optional: attach your evidence. Only its fingerprint goes on-chain; the file stays on your device. Share the file with the arbitrator."));
  }

  const sl = splitSlider("prop", d, fmt, null);
  parts.push(`<div style="margin-top:16px"><b>Propose a split</b><div class="note">The other side has 7 days to accept. Proposals are cleared when the deal is marked delivered or disputed.</div>${sl.html}<button id="propose" class="secondary">Propose this split</button></div>`);
  if (isSeller && d.state !== "Disputed") btn("cancel", "Cancel and refund the buyer", "secondary", "Returns 100% to the buyer, no fee. Not available once a dispute is open.");
  if (d.state === "Disputed" && n <= fallbackAt) parts.unshift(`<div class="note">Waiting for the arbitrator. Fallback split becomes available ${when(fallbackAt)}.</div>`);

  act.innerHTML = parts.join("");
  sl.bind();

  const on = (id, fn, ask) => { const b = $(id); if (b) b.onclick = (ev) => { if (ask && !confirm(ask())) return; run(ev.target, fn); }; };
  on("release", () => settle("release", false), () => `Release ${fmt(sellerNet)} to the seller? This can't be undone.`);
  bindCrank();
  on("revoke", () => send([E.revokeSplitIx(programId, me, addr)]));
  on("cancel", () => settle("cancel_by_seller", false), () => "Cancel the deal and refund the buyer in full?");
  on("deliver", async () => send([E.markDeliveredIx(programId, me, addr, await fileHash("proof-deliver"))]));
  on("dispute", async () => send([E.openDisputeIx(programId, me, addr, await fileHash("proof-dispute"))]), () => "Open a dispute? The arbitrator you both chose will decide.");
  on("accept", () => settle("accept_split", true, d.proposedBuyerBps), () => "Accept this split? The deal settles right away.");
  on("propose", () => send([E.proposeSplitIx(programId, me, addr, sl.bps())]));
}

// ---------------------------------------------------------------- evidence

const ZERO32 = "00".repeat(32);
const fileField = (id, note) => `<div class="note">${note}</div><input type="file" id="${id}" style="margin:4px 0 12px">`;

/** SHA-256 of the chosen file, computed in the browser; undefined if none chosen. */
async function fileHash(id) {
  const f = $(id)?.files?.[0];
  if (!f) return undefined;
  if (f.size > 200 * 1024 * 1024) throw new Error("That file is over 200 MB. Attach a smaller export or a zip of the key parts.");
  return new Uint8Array(await crypto.subtle.digest("SHA-256", await f.arrayBuffer()));
}

function evidenceCard(d) {
  const rows = [];
  if (d.deliveryEvidence !== ZERO32) rows.push(["Seller's delivery proof", d.deliveryEvidence]);
  if (d.disputeEvidence !== ZERO32) rows.push(["Dispute evidence", d.disputeEvidence]);
  if (!rows.length) return "";
  return `<div class="card">
    <div class="sub" style="margin:0">Evidence fingerprints</div>
    ${rows.map(([k, v]) => `<div class="row"><span>${k}</span><span class="mono addr">${v}</span></div>`).join("")}
    <div class="note">Each is the SHA-256 of a file a party attached. The files themselves were shared off-chain. Check one: <input type="file" id="ev-check"></div>
    <div id="ev-result" class="note"></div></div>`;
}

function bindEvidence(d) {
  const el = $("ev-check");
  if (!el) return;
  el.onchange = async () => {
    try {
      const h = E.toHex(await fileHash("ev-check"));
      const which = h === d.deliveryEvidence ? "the seller's delivery proof" : h === d.disputeEvidence ? "the dispute evidence" : null;
      $("ev-result").innerHTML = which ? `✅ This file matches ${which}, byte for byte.` : "❌ This file doesn't match either fingerprint.";
    } catch (e) { $("ev-result").textContent = e.message; }
  };
}

// -------------------------------------------------------------- amendments

const ROLE_LETTER = { buyer: "b", seller: "s", arbitrator: "g" };
const encodeAmend = (a) => btoa(JSON.stringify(a)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const toB64 = (u8) => btoa(String.fromCharCode(...u8));
const runningDeadline = (d) => d.state === "Funded" ? ["Delivery deadline", d.deliveryDeadline]
  : d.state === "Delivered" ? ["Review window", d.reviewDeadline] : ["Arbitrator's deadline", d.disputeOpenedAt + d.arbitrationWindow];

function amendCard(d) {
  const [label, at] = runningDeadline(d);
  return `<div class="card">
    <div class="sub" style="margin:0">Change the deal (both sides must agree)</div>
    <div class="note">Push back the ${label.toLowerCase()} (now ${when(at)}) and/or replace the arbitrator. You sign first; the change applies only once the other side${" "}(and any new arbitrator) sign too.</div>
    <label class="note">Extra days <input type="number" id="am-days" min="0" max="${E.MAX_EXTENSION_DAYS}" value="0" style="width:80px"></label>
    <label class="note">Arbitrator <input id="am-arb" class="mono" value="${d.arbitrator.toBase58()}" style="width:100%"></label>
    <button id="am-sign" class="secondary">✍️ Sign this change</button>
    <div id="am-out"></div></div>`;
}

function bindAmend(d, addr) {
  const b = $("am-sign");
  if (!b) return;
  b.onclick = async () => {
    try {
      if (!wallet?.signMessage) throw new Error("This wallet can't sign messages. Try Phantom or Solflare.");
      const days = Number($("am-days").value);
      if (!Number.isInteger(days) || days < 0 || days > E.MAX_EXTENSION_DAYS) throw new Error(`Extra days must be a whole number from 0 to ${E.MAX_EXTENSION_DAYS}.`);
      let arb;
      try { arb = new PublicKey($("am-arb").value.trim()); } catch { throw new Error("That arbitrator address isn't valid."); }
      if (arb.equals(d.buyer) || arb.equals(d.seller)) throw new Error("The arbitrator must be a third wallet.");
      if (!days && arb.equals(d.arbitrator)) throw new Error("That changes nothing.");
      const a = { n: d.amendCount, st: E.STATES.indexOf(d.state), arb: arb.toBase58(), ext: days * 86400, exp: now() + 3 * 86400 };
      history.replaceState(null, "", `?a=amend&deal=${addr.toBase58()}&p=${encodeAmend(a)}`);
      await route(); // the amendment view signs and shares
    } catch (e) { flash("err", esc(e.message)); }
  };
}

async function renderAmend() {
  let addr, a;
  try {
    addr = new PublicKey(q.get("deal"));
    const raw = q.get("p").replace(/-/g, "+").replace(/_/g, "/");
    a = JSON.parse(atob(raw));
    if (Object.keys(a).sort().join() !== "arb,exp,ext,n,st") throw 0;
    new PublicKey(a.arb);
  } catch { $("app").innerHTML = `<div class="msg err">This change link is broken or was altered.</div>`; return; }
  const info = await conn.getAccountInfo(addr);
  if (!info) { $("app").innerHTML = `<div class="card">This deal is closed.</div>`; return; }
  const d = E.verifyDealAccount(info, addr, programId);
  const back = `<a href="./?deal=${addr.toBase58()}">Back to the deal</a>`;
  if (d.amendCount !== a.n || E.STATES.indexOf(d.state) !== a.st) {
    $("app").innerHTML = `<div class="msg err">The deal has changed since this request was made, so these signatures no longer apply. Start a new change from the deal page. ${back}</div>`; return;
  }
  if (a.exp < now()) { $("app").innerHTML = `<div class="msg err">This change request expired ${esc(when(a.exp))}. ${back}</div>`; return; }
  const digest = E.amendDigest({ program: programId, deal: addr, amendCount: a.n, state: a.st, newArbitrator: a.arb, extendBy: a.ext, consentExpires: a.exp });
  const swap = a.arb !== d.arbitrator.toBase58();
  const keyOf = { buyer: d.buyer.toBase58(), seller: d.seller.toBase58(), arbitrator: a.arb };
  const needed = ["buyer", "seller", ...(swap ? ["arbitrator"] : [])];
  const sigs = {};
  for (const role of needed) {
    const v = q.get(ROLE_LETTER[role]);
    if (!v) continue;
    const sig = b64u(v);
    try { if (ed25519.verify(sig, new TextEncoder().encode(E.amendMessage(role, digest, a.exp)), new PublicKey(keyOf[role]).toBytes())) sigs[role] = sig; } catch {}
  }
  const [label, at] = runningDeadline(d);
  const changes = [];
  if (a.ext) changes.push(`<div class="row"><span>${label}</span><span>${esc(when(at))} → ${esc(when(Math.max(at, now()) + a.ext))} (+${a.ext / 86400} days)</span></div>`);
  if (swap) changes.push(`<div class="row"><span>Arbitrator</span><span class="mono addr">${esc(d.arbitrator.toBase58())} → ${esc(a.arb)}</span></div>`);
  const status = needed.map((r) => `${sigs[r] ? "✅" : "⏳"} ${r}`).join(" · ");
  $("app").innerHTML = `
    <div class="msg">Proposed change to a deal of ${esc(E.fromBaseUnits(d.amount, tokenFor(d.mint).decimals))} ${tokenFor(d.mint).symbol}. It applies only when the buyer, the seller${swap ? " and the new arbitrator" : ""} have all agreed. Valid until ${esc(when(a.exp))}.</div>
    <div class="card">${changes.join("")}<div class="note">Signatures: ${status}</div></div>
    <div class="card" id="act"></div>
    <div class="note">${back}</div>`;
  const act = $("act");
  const role = me ? Object.keys(keyOf).find((r) => needed.includes(r) && keyOf[r] === me.toBase58()) : null;
  const shareLink = () => {
    const u = new URL(location.href);
    for (const [r, s] of Object.entries(sigs)) u.searchParams.set(ROLE_LETTER[r], toB64(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""));
    return u.toString();
  };
  const announce = () => fetch("/api/amend", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ deal: addr.toBase58(), a, sigs: Object.fromEntries(Object.entries(sigs).map(([r, s]) => [ROLE_LETTER[r], toB64(s)])) }) })
    .then((r) => r.json()).catch(() => ({}));
  const isParty = role === "buyer" || role === "seller";
  const other = role === "buyer" ? "seller" : "buyer";
  const canSubmit = isParty && sigs[other] && (!swap || sigs.arbitrator);
  const shareBox = () => `<div class="note">Send this link to whoever still needs to sign:</div>
    <input class="mono" readonly value="${esc(shareLink())}" style="width:100%" onclick="this.select()">`;

  if (!me) { act.innerHTML = `<div class="note">Connect your wallet to sign or apply this change.</div>${shareBox()}`; return; }
  if (canSubmit) {
    act.innerHTML = `<button id="apply">🔧 Apply this change</button><div class="note">The ${other}${swap ? " and the new arbitrator have" : " has"} signed. Applying it is your agreement.</div>`;
    $("apply").onclick = (ev) => run(ev.target, async () => {
      const list = [{ role: other, key: keyOf[other], sig: sigs[other] }, ...(swap ? [{ role: "arbitrator", key: a.arb, sig: sigs.arbitrator }] : [])];
      const sig = await send(E.amendIxs(programId, me, addr, digest, { newArbitrator: a.arb, extendBy: a.ext, consentExpires: a.exp }, list));
      history.replaceState(null, "", `?deal=${addr.toBase58()}`);
      return sig;
    });
    return;
  }
  if (!role) { act.innerHTML = `<div class="note">This wallet isn't asked to sign this change.</div>${shareBox()}`; return; }
  if (sigs[role]) { act.innerHTML = `<div class="msg ok">You've signed. Waiting for the others.</div>${shareBox()}`; return; }
  if (!wallet?.signMessage) { act.innerHTML = `<div class="msg err">This wallet can't sign messages. Try Phantom or Solflare.</div>`; return; }
  const message = E.amendMessage(role, digest, a.exp);
  act.innerHTML = `<div class="note">Your wallet will show this text. Signing moves no funds; it's your agreement to exactly the change above.${role === "arbitrator" ? " As the new arbitrator you'd decide a split if there's a dispute, for the deal's agreed fee. Tejime doesn't appoint or pay you." : ""}</div>
    <pre class="mono" style="white-space:pre-wrap;font-size:12px">${esc(message)}</pre>
    <button id="sign">✍️ Sign as ${role}</button>`;
  $("sign").onclick = async (ev) => {
    ev.target.disabled = true;
    try {
      const r = await wallet.signMessage(new TextEncoder().encode(message), "utf8");
      const sig = new Uint8Array(r?.signature || r);
      if (!ed25519.verify(sig, new TextEncoder().encode(message), me.toBytes())) throw new Error("Your wallet returned a signature that doesn't match.");
      sigs[role] = sig;
      history.replaceState(null, "", shareLink());
      const out = await announce();
      await route();
      if (out?.posted) flash("ok", "Signed. The bot posted the change in your deal chat.");
      else flash("ok", "Signed. Send the link below to the others.");
    } catch (e) { ev.target.disabled = false; flash("err", esc(e.message || "Signing was cancelled.")); }
  };
}

// Received SOL arrives as wrapped SOL. One tap turns it back into normal SOL.
async function unwrapBox() {
  if (!me) return "";
  const bal = await tokenBalance(me, E.WSOL_MINT);
  if (bal === 0n) return "";
  return `<div class="card">You have ${E.fromBaseUnits(bal, 9)} wrapped SOL.<button id="unwrap" class="secondary">Unwrap to normal SOL</button></div>`;
}
function bindUnwrap() {
  const b = $("unwrap");
  if (b) b.onclick = (ev) => run(ev.target, () => send([E.unwrapSolIx(me)]));
}

// ------------------------------------------------------------ wallet check

async function renderVerify() {
  const v = { nonce: q.get("n") || "", wallet: q.get("w") || "", userId: q.get("u") || "", expires: Number(q.get("x")) };
  if (!/^[0-9a-f]{32}$/.test(v.nonce) || !/^\d{1,20}$/.test(v.userId) || !Number.isInteger(v.expires)) {
    $("app").innerHTML = `<div class="msg err">This link is broken. Send /wallet again in Telegram.</div>`;
    return;
  }
  try { new PublicKey(v.wallet); } catch { $("app").innerHTML = `<div class="msg err">This link is broken. Send /wallet again in Telegram.</div>`; return; }
  if (v.expires < now()) { $("app").innerHTML = `<div class="msg err">This link expired. Send /wallet again in Telegram.</div>`; return; }
  const message = E.walletProofMessage(v);
  $("app").innerHTML = `
    <div class="card">
      <div class="sub" style="margin:0">Verify your wallet</div>
      <div class="row"><span>Wallet</span><span class="mono addr">${esc(v.wallet)}</span></div>
      <div class="note">You'll sign this message. It proves you own the wallet and can't move any funds.</div>
      <pre class="mono" style="white-space:pre-wrap;font-size:12px">${esc(message)}</pre>
    </div>
    <div class="card" id="act"></div>`;
  const act = $("act");
  if (!me) { act.innerHTML = `<div class="note">Connect the wallet you're verifying.</div>`; return; }
  if (me.toBase58() !== v.wallet) {
    act.innerHTML = `<div class="msg err">You're connected as <span class="mono">${esc(me.toBase58())}</span>. Switch to <span class="mono">${esc(v.wallet)}</span> in your wallet app.</div>`;
    return;
  }
  if (!wallet.signMessage) { act.innerHTML = `<div class="msg err">This wallet can't sign messages. Try Phantom or Solflare.</div>`; return; }
  act.innerHTML = `<button id="sign">🔐 Sign and verify</button>`;
  $("sign").onclick = async (ev) => {
    ev.target.disabled = true;
    try {
      const r = await wallet.signMessage(new TextEncoder().encode(message), "utf8");
      const sigBytes = r?.signature || r;
      const sig = btoa(String.fromCharCode(...new Uint8Array(sigBytes)));
      const res = await fetch("/api/verify", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ n: v.nonce, sig }) });
      const out = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(out.error || "Verification failed.");
      act.innerHTML = `<div class="msg ok">✅ Wallet verified. You can go back to Telegram.</div>`;
    } catch (e) {
      ev.target.disabled = false;
      flash("err", esc(e.message || "Signing was cancelled."));
    }
  };
}

// ------------------------------------------------------------ verify the program

const LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
async function renderProgram() {
  const ex = (a) => `https://explorer.solana.com/address/${a}${CONFIG.cluster === "devnet" ? "?cluster=devnet" : ""}`;
  $("app").innerHTML = `
    <div class="card">
      <div class="sub" style="margin:0">Verify Tejime</div>
      <div class="note">Everything on this page is read live from the Solana ${esc(CONFIG.cluster)} network by your browser, not from our server.</div>
      <div class="row"><span>Program</span><span class="mono addr"><a href="${ex(programId.toBase58())}">${programId.toBase58()}</a></span></div>
      <div class="row"><span>Network</span><span>${esc(CONFIG.cluster)}${CONFIG.cluster === "devnet" ? " (test network: test tokens, no real value)" : ""}</span></div>
      <div class="row"><span>Locked?</span><span id="v-lock">checking…</span></div>
      <div class="row"><span>Program fingerprint (SHA-256)</span><span class="mono addr" id="v-hash">checking…</span></div>
      <div class="row"><span>Matches published release?</span><span id="v-match">checking…</span></div>
    </div>
    <div class="card">
      <div class="sub" style="margin:0">Fixed in the program</div>
      <div class="row"><span>Software fee</span><span>${pct(E.FEE_BPS)} of what the seller receives, paid at settlement to <span class="mono addr"><a href="${ex(feeWallet.toBase58())}">${feeWallet.toBase58()}</a></span></span></div>
      <div class="row"><span>Arbitrator fee cap</span><span>10%, chosen per deal by the parties, paid 100% to the arbitrator</span></div>
      <div class="row"><span>Tokens</span><span>USDC and SOL only</span></div>
      <div class="row"><span>Admin powers</span><span>None: no pause, no fee changes, no override of a deal. Only the upgrade key below, until it's removed.</span></div>
    </div>
    <div class="card" id="v-release"></div>`;
  try {
    const st = await E.programLockStatus(conn, programId);
    $("v-lock").innerHTML = st.locked ? "🔒 Yes: no one can change it" : `⚠️ Not yet. Upgrade key: <span class="mono">${esc(st.authority)}</span>`;
  } catch { $("v-lock").textContent = "couldn't check"; }
  let release = null;
  try { const r = await fetch("./release.json", { cache: "no-store" }); if (r.ok) release = await r.json(); } catch {}
  try {
    const prog = await conn.getAccountInfo(programId);
    if (!prog.owner.equals(LOADER)) throw new Error("not upgradeable-loader");
    const pd = await conn.getAccountInfo(new PublicKey(Uint8Array.from(prog.data).slice(4, 36)));
    const code = Uint8Array.from(pd.data).slice(45); // after the program-data header
    const len = release?.programBytes || code.length;
    const hash = E.toHex(sha256(code.slice(0, len)));
    $("v-hash").textContent = hash;
    const tail = code.slice(len);
    $("v-match").innerHTML = !release ? "no release record published"
      : release.programId !== programId.toBase58() ? "⚠️ the release record is for a different program"
      : hash === release.programSha256 && tail.every((b) => b === 0) ? `✅ Yes, byte for byte (built ${esc(String(release.builtAt).slice(0, 10))})`
      : "❌ No: the program on-chain isn't the published build";
  } catch { $("v-hash").textContent = "couldn't read"; $("v-match").textContent = "couldn't check"; }
  $("v-release").innerHTML = `
    <div class="sub" style="margin:0">Check it yourself</div>
    <div class="note">With the Solana command-line tools:</div>
    <pre class="mono" style="white-space:pre-wrap;font-size:12px">solana program dump -u ${CONFIG.cluster === "mainnet" ? "mainnet-beta" : "devnet"} ${programId.toBase58()} tejime.so
head -c ${release?.programBytes ?? "<size>"} tejime.so | sha256sum</pre>
    ${release ? `<div class="note">Release record: <a href="./release.json">release.json</a>. Toolchain: ${esc(release.toolchain?.cargoBuildSbf || "?")}, Anchor ${esc(release.toolchain?.anchorLang || "?")}.</div>` : ""}
    <div class="note">Source code, audit report and the lock transaction will be linked here at launch.</div>`;
}

// ------------------------------------------------------------------ router

async function route() {
  q = new URLSearchParams(location.search);
  renderWallet();
  try {
    if (q.get("a") === "amend" && q.get("deal")) await renderAmend();
    else if (q.get("deal")) await renderDeal();
    else if (q.get("a") === "create" && (q.get("p") || createParam)) await renderCreate();
    else if (q.get("a") === "verify") await renderVerify();
    else if (q.get("a") === "consent") await renderConsent();
    else if (q.get("a") === "program") await renderProgram();
    else $("app").innerHTML = `<div class="card">Open a deal link from the Telegram bot to get started.</div>`;
  } catch (e) {
    console.error(e);
    $("app").innerHTML = `<div class="msg err">Couldn't load: ${esc(e.message)}</div>`;
  }
}

// Say plainly whether the program can still be changed by its upgrade key.
async function showLock() {
  try {
    const st = await E.programLockStatus(conn, programId);
    $("lock").innerHTML = st.locked
      ? `🔒 <b>Program locked.</b> No one, including Tejime, can change its rules or move deal funds.`
      : `⚠️ <b>Program not locked yet</b>${CONFIG.cluster === "devnet" ? " (test network)" : ""}. Whoever holds its upgrade key (<span class="mono">${esc(st.authority)}</span>) could still change it and move deal funds. Only use amounts you'd trust that key-holder with.`;
  } catch { $("lock").textContent = "Couldn't check whether the program is locked."; }
}

route();
showLock();
setTimeout(() => connect(true), 300);
