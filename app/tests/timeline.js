// Deadlines, arbitration and proposals, run against the real compiled program
// in LiteSVM so the clock can be moved forward.
//   (cd programs/escrow && cargo build-sbf)   # default build (USDC + wSOL)
//   node tests/timeline.js
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { LiteSVM } from "litesvm";
import { getTransactionDecoder } from "@solana/kit";
import { Keypair, LAMPORTS_PER_SOL, PublicKey, Transaction } from "@solana/web3.js";
import * as E from "../web/escrow-client.js";
import { consentedCreate } from "./consent-helper.js";
import { ed25519 } from "@noble/curves/ed25519";
import { CONFIG } from "../web/config.js";

const PID = new PublicKey(CONFIG.programId);
const FEE = new PublicKey(CONFIG.feeWallet);
const idl = JSON.parse(readFileSync(new URL("../../idl.json", import.meta.url)));
const errCode = Object.fromEntries(idl.errors.map((e) => [e.name, e.code]));
const svm = new LiteSVM();
svm.addProgramFromFile(PID.toBase58(), new URL("../../target/deploy/escrow.so", import.meta.url).pathname);

// LiteSVM ships the token programs but not the wrapped-SOL mint account: add it (9 decimals, no authorities).
{
  const data = new Uint8Array(82);
  data[44] = 9; data[45] = 1;
  svm.setAccount({ address: E.WSOL_MINT.toBase58(), data, executable: false, lamports: 1_000_000_000n,
    programAddress: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", space: 82n });
}

const DAY = 86400;
const now = () => Number(svm.getClock().unixTimestamp);
function warp(seconds) {
  const c = svm.getClock();
  c.unixTimestamp += BigInt(seconds);
  c.slot += BigInt(Math.max(1, Math.floor(seconds / 0.4)));
  svm.setClock(c);
  svm.expireBlockhash();
}
function send(signers, ixs) {
  svm.expireBlockhash();
  const tx = new Transaction().add(...ixs);
  tx.recentBlockhash = svm.latestBlockhash();
  tx.feePayer = signers[0].publicKey;
  tx.sign(...signers);
  const r = svm.sendTransaction(getTransactionDecoder().decode(tx.serialize())); // classic tx → LiteSVM's format
  if (r.constructor.name === "FailedTransactionMetadata") {
    const logs = r.meta().logs().join("\n");
    const m = /custom program error: (0x[0-9a-f]+)/.exec(logs) || /Error Number: (\d+)/.exec(logs);
    const e = new Error(logs.split("\n").slice(-4).join(" | "));
    e.code = m ? Number(m[1]) : null;
    throw e;
  }
  return r;
}
const fails = (name, fn) => {
  try { fn(); } catch (e) { assert.equal(e.code, errCode[name], `expected ${name}, got: ${e.message}`); return; }
  assert.fail(`expected ${name}, but it succeeded`);
};
const account = (pk) => {
  const a = svm.getAccount(pk.toBase58());
  return a.exists ? { owner: new PublicKey(a.programAddress), data: Buffer.from(a.data) } : null;
};
// Refused either by Solana's Ed25519 check (bad signature: no program error code) or by Tejime with `name`.
const refused = (name, fn) => {
  try { fn(); } catch (e) { assert.ok(e.code === null || e.code === errCode[name], `expected ${name} or a signature failure, got: ${e.message}`); return; }
  assert.fail("expected a refusal, but it succeeded");
};
const wsol = (owner) => {
  const a = account(E.ata(owner, E.WSOL_MINT));
  return a ? E.decodeTokenAccount(a).amount : 0n;
};
const kp = () => { const k = Keypair.generate(); svm.airdrop(k.publicKey.toBase58(), BigInt(20 * LAMPORTS_PER_SOL)); return k; };

const AMOUNT = 1_000_000_000n; // 1 SOL
let nextId = 1n;
function dealParams({ days = 7, window = 14, arbFee = 500, fallback = 5000, review = E.DEFAULT_REVIEW_PERIOD, period } = {}) {
  const buyer = kp(), seller = kp(), arb = kp();
  return { buyer, seller, arb, p: {
    buyer: buyer.publicKey, seller: seller.publicKey, arbitrator: arb.publicKey, mint: E.WSOL_MINT, dealId: nextId++, amount: AMOUNT,
    deliveryPeriod: period ?? days * DAY, reviewPeriod: review, arbitrationWindow: window * DAY,
    arbitratorFeeBps: arbFee, fallbackBuyerBps: fallback, termsHash: new Uint8Array(32), consentExpires: now() + 3600 } };
}
function newDeal(opts = {}) {
  const { buyer, seller, arb, p } = dealParams(opts);
  const { ixs, deal } = consentedCreate(PID, p, seller, arb);
  send([buyer], [...E.wrapSolIxs(buyer.publicKey, AMOUNT), ...ixs]);
  return { buyer, seller, arb, deal };
}
const dealOf = (x) => { const a = account(x.deal); return a && E.verifyDealAccount(a, x.deal, PID); };
const settle = (x, name, caller, bps) => send([caller], E.settleIxs(PID, FEE, name, caller.publicKey, x.deal, dealOf(x), bps));
const deliver = (x) => send([x.seller], [E.markDeliveredIx(PID, x.seller.publicKey, x.deal)]);
const dispute = (x) => send([x.buyer], [E.openDisputeIx(PID, x.buyer.publicKey, x.deal)]);
const resolve = (x, bps) => send([x.arb], E.resolveIxs(PID, FEE, x.arb.publicKey, x.deal, dealOf(x), bps));

let passed = 0;
const step = (name, fn) => { fn(); passed++; console.log("  ✓", name); };

step("delivery period must be 1 hour to 180 days", () => {
  fails("BadDeadline", () => newDeal({ period: 181 * DAY }));
  fails("BadDeadline", () => newDeal({ period: 30 * 60 }));
  newDeal({ period: 180 * DAY });
  const x = newDeal({ period: 3600 });
  assert.equal(dealOf(x).deliveryDeadline, now() + 3600, "deadline = funding time + period");
});

// ------------------------------------------------------------ consent attacks
step("consent: a deal can't be created without both the seller's and arbitrator's signatures", () => {
  const { buyer, seller, arb, p } = dealParams();
  const c = consentedCreate(PID, p, seller, arb);
  const wrap = E.wrapSolIxs(buyer.publicKey, AMOUNT);
  fails("ConsentMissing", () => send([buyer], [...wrap, c.ix]));                         // none
  fails("ConsentMissing", () => send([buyer], [...wrap, c.consent[0], c.ix]));           // seller only
  fails("ConsentMissing", () => send([buyer], [...wrap, c.consent[1], c.ix]));           // arbitrator only
  fails("ConsentMissing", () => send([buyer], [...wrap, c.ix, ...c.consent]));           // after create_deal, not before
});

step("consent: signatures by the wrong keys are refused", () => {
  const { buyer, seller, arb, p } = dealParams();
  const impostor = kp();
  refused("ConsentMissing", () => send([buyer], [...E.wrapSolIxs(buyer.publicKey, AMOUNT), ...consentedCreate(PID, p, impostor, arb).ixs]));
  refused("ConsentMissing", () => send([buyer], [...E.wrapSolIxs(buyer.publicKey, AMOUNT), ...consentedCreate(PID, p, seller, impostor).ixs]));
  refused("ConsentMissing", () => send([buyer], [...E.wrapSolIxs(buyer.publicKey, AMOUNT), ...consentedCreate(PID, p, buyer, buyer).ixs]));
  // An impostor's consent placed under the impostor's own key (a valid signature) is valid but for the wrong party.
  const c = consentedCreate(PID, { ...p, seller: impostor.publicKey }, impostor, arb);
  fails("ConsentMissing", () => send([buyer], [...E.wrapSolIxs(buyer.publicKey, AMOUNT), ...c.consent, E.createDealIx(PID, p).ix]));
});

step("consent: signed for different terms (amount, fee, fallback, period, terms, deal) is refused", () => {
  for (const override of [{ amount: AMOUNT / 2n }, { arbitratorFeeBps: 100 }, { fallbackBuyerBps: 9000 },
    { deliveryPeriod: 30 * DAY }, { termsHash: new Uint8Array(32).fill(1) }, { deal: kp().publicKey },
    { reviewPeriod: 3600 }, { arbitrationWindow: DAY }, { buyer: kp().publicKey }, { program: kp().publicKey }]) {
    const { buyer, seller, arb, p } = dealParams();
    fails("ConsentMissing", () => send([buyer], [...E.wrapSolIxs(buyer.publicKey, AMOUNT), ...consentedCreate(PID, p, seller, arb, { override }).ixs]));
  }
});

step("consent: roles can't be swapped, and expired consent is refused", () => {
  const a = dealParams();
  refused("ConsentMissing", () => send([a.buyer], [...E.wrapSolIxs(a.buyer.publicKey, AMOUNT),
    ...consentedCreate(PID, a.p, a.seller, a.arb, { sellerRole: "arbitrator", arbRole: "seller" }).ixs]));
  const b = dealParams();
  b.p.consentExpires = now() - 1;
  fails("ConsentExpired", () => send([b.buyer], [...E.wrapSolIxs(b.buyer.publicKey, AMOUNT), ...consentedCreate(PID, b.p, b.seller, b.arb).ixs]));
  const c = dealParams();
  const signed = consentedCreate(PID, c.p, c.seller, c.arb); // signed now, valid 1 hour
  warp(3601);
  fails("ConsentExpired", () => send([c.buyer], [...E.wrapSolIxs(c.buyer.publicKey, AMOUNT), ...signed.ixs]));
});

step("consent: a consent can't be reused for a second deal", () => {
  const { buyer, seller, arb, p } = dealParams();
  const first = consentedCreate(PID, p, seller, arb);
  send([buyer], [...E.wrapSolIxs(buyer.publicKey, AMOUNT), ...first.ixs]);
  const again = E.createDealIx(PID, { ...p, dealId: nextId++ }); // same terms, new deal id → different digest
  fails("ConsentMissing", () => send([buyer], [...E.wrapSolIxs(buyer.publicKey, AMOUNT), ...first.consent, again.ix]));
});

step("consent: an Ed25519 instruction pointing at another instruction's data is ignored", () => {
  const { buyer, seller, arb, p } = dealParams();
  const c = consentedCreate(PID, p, seller, arb);
  // Rewrite the seller's consent so its message offset points at instruction 0 instead of itself.
  const forged = c.consent[0];
  const data = Buffer.from(forged.data);
  data.writeUInt16LE(0, 2 + 12); // message_instruction_index
  forged.data = data;
  try { send([buyer], [...E.wrapSolIxs(buyer.publicKey, AMOUNT), forged, c.consent[1], c.ix]); assert.fail("accepted"); }
  catch (e) { assert.ok(e.code === errCode.ConsentMissing || e.code === null, e.message); } // refused by the program or the signature check
});

step("a full funding transaction with both consents fits Solana's size limit", () => {
  const { buyer, seller, arb, p } = dealParams();
  const tx = new Transaction().add(...E.wrapSolIxs(buyer.publicKey, AMOUNT), ...consentedCreate(PID, p, seller, arb).ixs);
  tx.recentBlockhash = svm.latestBlockhash(); tx.feePayer = buyer.publicKey; tx.sign(buyer);
  const size = tx.serialize().length;
  assert.ok(size <= 1232, `transaction is ${size} bytes`);
  console.log(`    (funding transaction with consents: ${size} of 1232 bytes)`);
});

step("claim after review: refused early, then anyone can trigger it and only the seller is paid", () => {
  const x = newDeal(); deliver(x);
  const stranger = kp();
  fails("ReviewWindowOpen", () => settle(x, "claim_after_review", stranger));
  warp(E.DEFAULT_REVIEW_PERIOD + 1);
  const fee0 = wsol(FEE);
  settle(x, "claim_after_review", stranger);
  const p = E.previewSplit(AMOUNT, 0);
  assert.equal(wsol(x.seller.publicKey), p.seller);
  assert.equal(wsol(FEE) - fee0, p.fee);
  assert.equal(wsol(stranger.publicKey), 0n);
  assert.equal(account(x.deal), null);
});

step("refund after deadline: refused early, then anyone can trigger it and only the buyer is paid", () => {
  const x = newDeal({ days: 2 });
  const stranger = kp();
  fails("DeadlineNotPassed", () => settle(x, "refund_after_deadline", stranger));
  warp(2 * DAY + 1);
  fails("DeadlinePassed", () => deliver(x));
  settle(x, "refund_after_deadline", stranger);
  assert.equal(wsol(x.buyer.publicKey), AMOUNT);
  assert.equal(account(x.deal), null);
});

step("arbitrator can rule up to the last second of the window, not after", () => {
  const x = newDeal({ window: 3 }); deliver(x); dispute(x);
  const deadline = dealOf(x).disputeOpenedAt + 3 * DAY;
  warp(deadline - now());
  fails("ArbitrationWindowOpen", () => settle(x, "fallback_settle", kp()));
  resolve(x, 6000); // exactly at the deadline: allowed
  const y = newDeal({ window: 3 }); deliver(y); dispute(y);
  warp(3 * DAY + 1);
  fails("ArbitrationWindowClosed", () => resolve(y, 10000));
});

step("fallback: anyone can apply it after the window; no arbitrator fee", () => {
  const x = newDeal({ window: 1, fallback: 7000 }); deliver(x); dispute(x);
  warp(DAY + 1);
  settle(x, "fallback_settle", kp());
  const p = E.previewSplit(AMOUNT, 7000);
  assert.equal(wsol(x.buyer.publicKey), p.buyer);
  assert.equal(wsol(x.seller.publicKey), p.seller);
  assert.equal(wsol(x.arb.publicKey), 0n);
});

step("arbitration matrix: the arbitrator gets the same fee for 0%, 30%, 50% and 100% rulings", () => {
  for (const bps of [0, 3000, 5000, 10000]) {
    const x = newDeal({ arbFee: 500 }); deliver(x); dispute(x);
    const fee0 = wsol(FEE);
    resolve(x, bps);
    const p = E.previewSplit(AMOUNT, bps, 500);
    assert.equal(wsol(x.arb.publicKey), 50_000_000n, `arbitrator at ${bps}`);
    assert.equal(wsol(x.buyer.publicKey), p.buyer, `buyer at ${bps}`);
    assert.equal(wsol(x.seller.publicKey), p.seller, `seller at ${bps}`);
    assert.equal(wsol(FEE) - fee0, p.fee, `software fee at ${bps}`);
    assert.equal(p.buyer + p.seller + p.arbitrator + p.fee, AMOUNT);
  }
});

step("seller can cancel before a dispute, not during one", () => {
  const x = newDeal(); deliver(x); dispute(x);
  fails("WrongState", () => settle(x, "cancel_by_seller", x.seller));
  const y = newDeal(); deliver(y);
  settle(y, "cancel_by_seller", y.seller);
  assert.equal(wsol(y.buyer.publicKey), AMOUNT);
});

step("split proposals: cleared on delivery and dispute, expire after 7 days, can be withdrawn", () => {
  const propose = (x, who, bps) => send([who], [E.proposeSplitIx(PID, who.publicKey, x.deal, bps)]);
  const accept = (x, who, bps) => settle(x, "accept_split", who, bps);

  const a = newDeal();
  propose(a, a.buyer, 10000); // "give me everything" while still funded
  deliver(a);
  fails("NoProposal", () => accept(a, a.seller, 10000));

  const b = newDeal(); deliver(b);
  propose(b, b.seller, 0);
  dispute(b);
  fails("NoProposal", () => accept(b, b.buyer, 0));

  const c = newDeal();
  propose(c, c.seller, 2000);
  warp(E.PROPOSAL_TTL + 1);
  fails("ProposalExpired", () => accept(c, c.buyer, 2000));

  const d = newDeal();
  propose(d, d.seller, 2000);
  fails("NoProposal", () => send([d.buyer], [E.revokeSplitIx(PID, d.buyer.publicKey, d.deal)])); // only the proposer
  send([d.seller], [E.revokeSplitIx(PID, d.seller.publicKey, d.deal)]);
  fails("NoProposal", () => accept(d, d.buyer, 2000));
  propose(d, d.seller, 2500);
  fails("ProposalChanged", () => accept(d, d.buyer, 2000));
  accept(d, d.buyer, 2500);
  assert.equal(wsol(d.buyer.publicKey), E.previewSplit(AMOUNT, 2500).buyer);
});

// ---------------------------------------------------------------- evidence
step("evidence: delivery and dispute fingerprints are stored and announced", () => {
  const x = newDeal();
  const proof = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
  const r = send([x.seller], [E.markDeliveredIx(PID, x.seller.publicKey, x.deal, proof)]);
  assert.equal(dealOf(x).deliveryEvidence, E.toHex(proof));
  const ev = E.parseEvents(r.logs(), PID).find((e) => e.name === "DealDelivered");
  assert.equal(ev.evidenceHash, E.toHex(proof));
  const counter = new Uint8Array(32).fill(0xab);
  send([x.buyer], [E.openDisputeIx(PID, x.buyer.publicKey, x.deal, counter)]);
  assert.equal(dealOf(x).disputeEvidence, "ab".repeat(32));
  assert.equal(dealOf(x).deliveryEvidence, E.toHex(proof), "the seller's fingerprint is kept");
  const y = newDeal(); deliver(y);
  assert.equal(dealOf(y).deliveryEvidence, "00".repeat(32), "no fingerprint = zeros");
});

// --------------------------------------------------------------- amendments
const enc = new TextEncoder();
function amend(x, caller, signers, { newArbitrator, extendBy = 0, expires = now() + 3600, roleOverride = {}, digestOverride = {} } = {}) {
  const d = dealOf(x);
  newArbitrator = newArbitrator ?? d.arbitrator;
  const terms = { program: PID, deal: x.deal, amendCount: d.amendCount, state: d.state, newArbitrator, extendBy, consentExpires: expires, ...digestOverride };
  const digest = E.amendDigest(terms);
  const sigs = signers.map(({ role, kp: k }) => ({ role, key: k.publicKey,
    sig: ed25519.sign(enc.encode(E.amendMessage(roleOverride[role] ?? role, digest, expires)), k.secretKey.slice(0, 32)) }));
  return send([caller], E.amendIxs(PID, caller.publicKey, x.deal, digest, { newArbitrator, extendBy, consentExpires: expires }, sigs));
}

step("amend: buyer and seller extend the delivery deadline", () => {
  const x = newDeal({ days: 2 });
  const before = dealOf(x).deliveryDeadline;
  const r = amend(x, x.buyer, [{ role: "seller", kp: x.seller }], { extendBy: 3 * DAY });
  assert.equal(dealOf(x).deliveryDeadline, before + 3 * DAY);
  assert.equal(dealOf(x).amendCount, 1);
  const ev = E.parseEvents(r.logs(), PID).find((e) => e.name === "DealAmended");
  assert.equal(ev.state, "Funded"); assert.equal(ev.newDeadline, before + 3 * DAY);
  warp(2 * DAY + 10);
  fails("DeadlineNotPassed", () => settle(x, "refund_after_deadline", x.buyer));
  deliver(x); // still in time thanks to the extension
});

step("amend: a passed deadline is extended from now", () => {
  const x = newDeal({ days: 1 });
  warp(2 * DAY);
  amend(x, x.seller, [{ role: "buyer", kp: x.buyer }], { extendBy: DAY });
  assert.equal(dealOf(x).deliveryDeadline, now() + DAY);
});

step("amend: extends the review window when delivered", () => {
  const x = newDeal(); deliver(x);
  const before = dealOf(x).reviewDeadline;
  amend(x, x.seller, [{ role: "buyer", kp: x.buyer }], { extendBy: 5 * DAY });
  assert.equal(dealOf(x).reviewDeadline, before + 5 * DAY);
  assert.equal(dealOf(x).deliveryDeadline > 0, true);
});

step("amend: swap the arbitrator mid-dispute; the old one can no longer rule", () => {
  const x = newDeal({ window: 3 }); deliver(x); dispute(x);
  const fresh = kp();
  amend(x, x.buyer, [{ role: "seller", kp: x.seller }, { role: "arbitrator", kp: fresh }], { newArbitrator: fresh.publicKey, extendBy: 2 * DAY });
  const d = dealOf(x);
  assert.ok(d.arbitrator.equals(fresh.publicKey));
  fails("Unauthorized", () => resolve(x, 5000));
  warp(4 * DAY); // past the original 3-day window, inside the extended one
  fails("ArbitrationWindowOpen", () => settle(x, "fallback_settle", x.buyer));
  send([fresh], E.resolveIxs(PID, FEE, fresh.publicKey, x.deal, dealOf(x), 10000));
  assert.equal(account(x.deal), null, "settled by the new arbitrator");
});

step("amend: refused without the other party, the new arbitrator, or with bad values", () => {
  const x = newDeal();
  const fresh = kp(), stranger = kp();
  fails("ConsentMissing", () => amend(x, x.buyer, [], { extendBy: DAY }));                                     // no seller
  fails("ConsentMissing", () => amend(x, x.buyer, [{ role: "buyer", kp: x.buyer }], { extendBy: DAY }));        // self-signed only
  fails("ConsentMissing", () => amend(x, x.buyer, [{ role: "seller", kp: x.seller }], { newArbitrator: fresh.publicKey })); // new arb didn't sign
  refused("ConsentMissing", () => amend(x, x.buyer, [{ role: "seller", kp: x.seller }], { extendBy: DAY, roleOverride: { seller: "buyer" } })); // wrong role text
  fails("ConsentMissing", () => amend(x, x.buyer, [{ role: "seller", kp: x.seller }], { extendBy: DAY, digestOverride: { extendBy: 90 * DAY } })); // signed other terms
  fails("ConsentMissing", () => amend(x, x.buyer, [{ role: "seller", kp: stranger }], { extendBy: DAY }));      // wrong key
  fails("Unauthorized", () => amend(x, stranger, [{ role: "seller", kp: x.seller }], { extendBy: DAY }));
  fails("Unauthorized", () => amend(x, x.arb, [{ role: "seller", kp: x.seller }], { extendBy: DAY }));          // old arbitrator can't amend
  fails("NothingToAmend", () => amend(x, x.buyer, [{ role: "seller", kp: x.seller }], {}));
  fails("BadExtension", () => amend(x, x.buyer, [{ role: "seller", kp: x.seller }], { extendBy: 181 * DAY }));
  fails("BadExtension", () => amend(x, x.buyer, [{ role: "seller", kp: x.seller }], { extendBy: -1 }));
  fails("BadArbitrator", () => amend(x, x.buyer, [{ role: "seller", kp: x.seller }, { role: "arbitrator", kp: x.seller }], { newArbitrator: x.seller.publicKey }));
  fails("ConsentExpired", () => amend(x, x.buyer, [{ role: "seller", kp: x.seller }], { extendBy: DAY, expires: now() - 1 }));
  assert.equal(dealOf(x).amendCount, 0);
});

step("amend: a signed amendment can't be replayed or used in another state", () => {
  const x = newDeal();
  const d = dealOf(x);
  const expires = now() + 3600;
  const terms = { program: PID, deal: x.deal, amendCount: d.amendCount, state: d.state, newArbitrator: d.arbitrator, extendBy: DAY, consentExpires: expires };
  const digest = E.amendDigest(terms);
  const sig = ed25519.sign(enc.encode(E.amendMessage("seller", digest, expires)), x.seller.secretKey.slice(0, 32));
  const ixs = () => E.amendIxs(PID, x.buyer.publicKey, x.deal, digest, { newArbitrator: d.arbitrator, extendBy: DAY, consentExpires: expires },
    [{ role: "seller", key: x.seller.publicKey, sig }]);
  send([x.buyer], ixs());
  fails("ConsentMissing", () => send([x.buyer], ixs())); // amendment count moved on
  const y = newDeal();
  const dy = dealOf(y);
  const funded = E.amendDigest({ program: PID, deal: y.deal, amendCount: 0, state: "Funded", newArbitrator: dy.arbitrator, extendBy: DAY, consentExpires: expires });
  const sigY = ed25519.sign(enc.encode(E.amendMessage("seller", funded, expires)), y.seller.secretKey.slice(0, 32));
  deliver(y); // state changes before the buyer uses the seller's signature
  fails("ConsentMissing", () => send([y.buyer], E.amendIxs(PID, y.buyer.publicKey, y.deal, funded,
    { newArbitrator: dy.arbitrator, extendBy: DAY, consentExpires: expires }, [{ role: "seller", key: y.seller.publicKey, sig: sigY }])));
});

console.log(`\ntimeline: ${passed} passed`);
