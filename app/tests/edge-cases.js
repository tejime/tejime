// Edge cases against the real compiled program in LiteSVM:
// racing settlements, missing token accounts, too little SOL, extra tokens in
// a vault, and rounding on tiny amounts.
//   (cd programs/escrow && cargo build-sbf)   # default build
//   node tests/edge-cases.js
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { LiteSVM } from "litesvm";
import { getTransactionDecoder } from "@solana/kit";
import { Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, Transaction, TransactionInstruction } from "@solana/web3.js";
import * as E from "../web/escrow-client.js";
import { CONFIG } from "../web/config.js";
import { consentedCreate } from "./consent-helper.js";

const PID = new PublicKey(CONFIG.programId), FEE = new PublicKey(CONFIG.feeWallet);
const idl = JSON.parse(readFileSync(new URL("../../idl.json", import.meta.url)));
const errCode = Object.fromEntries(idl.errors.map((e) => [e.name, e.code]));
const svm = new LiteSVM();
svm.addProgramFromFile(PID.toBase58(), new URL("../../target/deploy/escrow.so", import.meta.url).pathname);
{
  const data = new Uint8Array(82); data[44] = 9; data[45] = 1;
  svm.setAccount({ address: E.WSOL_MINT.toBase58(), data, executable: false, lamports: 1_000_000_000n,
    programAddress: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", space: 82n });
}
const DAY = 86400;
const now = () => Number(svm.getClock().unixTimestamp);
const warp = (sec) => { const c = svm.getClock(); c.unixTimestamp += BigInt(sec); c.slot += BigInt(Math.ceil(sec / 0.4)); svm.setClock(c); svm.expireBlockhash(); };
const build = (signers, ixs) => {
  const tx = new Transaction().add(...ixs);
  tx.recentBlockhash = svm.latestBlockhash(); tx.feePayer = signers[0].publicKey; tx.sign(...signers);
  return tx;
};
const submit = (tx) => {
  const r = svm.sendTransaction(getTransactionDecoder().decode(tx.serialize()));
  if (r.constructor.name === "FailedTransactionMetadata") {
    const logs = r.meta().logs().join("\n");
    const m = /custom program error: (0x[0-9a-f]+)/.exec(logs) || /Error Number: (\d+)/.exec(logs);
    const e = new Error(logs.split("\n").slice(-3).join(" | ") || String(r.err()));
    e.code = m ? Number(m[1]) : null; e.logs = logs;
    throw e;
  }
};
const send = (signers, ixs) => { svm.expireBlockhash(); submit(build(signers, ixs)); };
const account = (pk) => { const a = svm.getAccount(pk.toBase58()); return a.exists ? { owner: new PublicKey(a.programAddress), data: Buffer.from(a.data), lamports: a.lamports } : null; };
const wsol = (owner) => { const a = account(E.ata(owner, E.WSOL_MINT)); return a ? E.decodeTokenAccount(a).amount : 0n; };
const kp = (sol = 20) => { const k = Keypair.generate(); svm.airdrop(k.publicKey.toBase58(), BigInt(Math.round(sol * LAMPORTS_PER_SOL))); return k; };
const dealOf = (x) => { const a = account(x.deal); return a && E.verifyDealAccount(a, x.deal, PID); };
const vaultAmount = (x) => { const a = account(E.vaultPda(PID, x.deal)); return a ? E.decodeTokenAccount(a).amount : null; };
let nextId = 1n;
function newDeal({ amount = 1_000_000_000n, arbFee = 500, fallback = 5000, buyer = kp() } = {}) {
  const seller = kp(), arb = kp();
  const { ixs, deal } = consentedCreate(PID, { buyer: buyer.publicKey, seller: seller.publicKey, arbitrator: arb.publicKey,
    mint: E.WSOL_MINT, dealId: nextId++, amount, deliveryPeriod: 7 * DAY, reviewPeriod: E.DEFAULT_REVIEW_PERIOD,
    arbitrationWindow: 14 * DAY, arbitratorFeeBps: arbFee, fallbackBuyerBps: fallback, termsHash: new Uint8Array(32),
    consentExpires: now() + 3600 }, seller, arb);
  send([buyer], E.wrapSolIxs(buyer.publicKey, amount));
  send([buyer], ixs);
  return { buyer, seller, arb, deal, amount };
}
const settleTx = (x, name, caller, bps) => build([caller], E.settleIxs(PID, FEE, name, caller.publicKey, x.deal, dealOf(x), bps));
let passed = 0;
const step = (name, fn) => { fn(); passed++; console.log("  ✓", name); };

step("two settlements racing: only the first lands, and funds move exactly once", () => {
  const x = newDeal();
  send([x.seller], [E.markDeliveredIx(PID, x.seller.publicKey, x.deal)]);
  svm.expireBlockhash();
  // Both built against the same open deal, in the same block.
  const release = settleTx(x, "release", x.buyer);
  const cancel = settleTx(x, "cancel_by_seller", x.seller);
  submit(release);
  assert.throws(() => submit(cancel));
  assert.equal(wsol(x.seller.publicKey), E.previewSplit(x.amount, 0).seller);
  assert.equal(wsol(x.buyer.publicKey), 0n, "buyer was also refunded");
  assert.equal(account(x.deal), null);
});

step("the same settlement sent twice: the second is refused, nothing paid twice", () => {
  const x = newDeal();
  const d = dealOf(x); // the state both copies were built from
  submit(build([x.buyer], E.settleIxs(PID, FEE, "release", x.buyer.publicKey, x.deal, d)));
  svm.expireBlockhash();
  let err;
  try { submit(build([x.buyer], E.settleIxs(PID, FEE, "release", x.buyer.publicKey, x.deal, d))); } catch (e) { err = e; }
  assert.ok(err && /AccountNotInitialized|3012|0xbc4/.test(err.logs + err.message), "second copy not refused by the program: " + err?.message);
  assert.equal(wsol(x.seller.publicKey), E.previewSplit(x.amount, 0).seller);
});

step("arbitrator ruling racing a mutual split: one wins, the other is refused", () => {
  const x = newDeal();
  send([x.seller], [E.markDeliveredIx(PID, x.seller.publicKey, x.deal)]);
  send([x.buyer], [E.openDisputeIx(PID, x.buyer.publicKey, x.deal)]);
  send([x.seller], [E.proposeSplitIx(PID, x.seller.publicKey, x.deal, 4000)]);
  svm.expireBlockhash();
  const accept = settleTx(x, "accept_split", x.buyer, 4000);
  const rule = build([x.arb], E.resolveIxs(PID, FEE, x.arb.publicKey, x.deal, dealOf(x), 10000));
  submit(accept);
  assert.throws(() => submit(rule));
  assert.equal(wsol(x.buyer.publicKey), E.previewSplit(x.amount, 4000).buyer);
  assert.equal(wsol(x.arb.publicKey), 0n);
});

step("missing token accounts: settling without creating them fails cleanly, then works with them", () => {
  const x = newDeal();
  const settleOnly = E.settleIxs(PID, FEE, "release", x.buyer.publicKey, x.deal, dealOf(x)).at(-1); // no account creation
  assert.equal(account(E.ata(x.seller.publicKey, E.WSOL_MINT)), null);
  assert.throws(() => send([x.buyer], [settleOnly]));
  assert.equal(vaultAmount(x), x.amount, "vault changed after a failed settlement");
  send([x.buyer], E.settleIxs(PID, FEE, "release", x.buyer.publicKey, x.deal, dealOf(x)));
  assert.equal(wsol(x.seller.publicKey), E.previewSplit(x.amount, 0).seller);
});

step("too little SOL: funding fails and leaves the buyer's tokens where they were", () => {
  const buyer = kp(3);
  send([buyer], E.wrapSolIxs(buyer.publicKey, 1_000_000_000n));
  const left = account(buyer.publicKey).lamports;
  send([buyer], [SystemProgram.transfer({ fromPubkey: buyer.publicKey, toPubkey: kp(0.01).publicKey, lamports: Number(left) - 1_000_000 })]);
  const seller = kp(), arb = kp();
  const { ixs, deal } = consentedCreate(PID, { buyer: buyer.publicKey, seller: seller.publicKey, arbitrator: arb.publicKey,
    mint: E.WSOL_MINT, dealId: nextId++, amount: 1_000_000_000n, deliveryPeriod: 7 * DAY, reviewPeriod: E.DEFAULT_REVIEW_PERIOD,
    arbitrationWindow: 14 * DAY, arbitratorFeeBps: 300, fallbackBuyerBps: 5000, termsHash: new Uint8Array(32), consentExpires: now() + 3600 }, seller, arb);
  assert.throws(() => send([buyer], ixs)); // can't pay rent for the deal and vault accounts
  assert.equal(account(deal), null);
  assert.equal(wsol(buyer.publicKey), 1_000_000_000n);
});

step("too little SOL to trigger a payout: it fails without touching the deal; someone funded can do it", () => {
  const x = newDeal();
  send([x.seller], [E.markDeliveredIx(PID, x.seller.publicKey, x.deal)]);
  warp(E.DEFAULT_REVIEW_PERIOD + 1);
  const broke = kp(0.001);
  assert.throws(() => submit(settleTx(x, "claim_after_review", broke))); // can't pay for the seller's token account
  assert.equal(vaultAmount(x), x.amount);
  send([x.seller], E.settleIxs(PID, FEE, "claim_after_review", x.seller.publicKey, x.deal, dealOf(x)));
  assert.equal(wsol(x.seller.publicKey), E.previewSplit(x.amount, 0).seller);
});

step("extra tokens sent to a vault go back to the buyer, on every kind of settlement", () => {
  const donate = (x, amt) => {
    const giver = kp();
    send([giver], E.wrapSolIxs(giver.publicKey, amt));
    const data = Buffer.alloc(9); data[0] = 3; data.writeBigUInt64LE(amt, 1); // SPL Token Transfer
    send([giver], [new TransactionInstruction({ programId: E.TOKEN_PROGRAM, data, keys: [
      { pubkey: E.ata(giver.publicKey, E.WSOL_MINT), isSigner: false, isWritable: true },
      { pubkey: E.vaultPda(PID, x.deal), isSigner: false, isWritable: true },
      { pubkey: giver.publicKey, isSigner: true, isWritable: false }] })]);
  };
  const EXTRA = 123_456_789n;
  const r = newDeal(); donate(r, EXTRA);
  send([r.buyer], E.settleIxs(PID, FEE, "release", r.buyer.publicKey, r.deal, dealOf(r)));
  assert.equal(wsol(r.seller.publicKey), E.previewSplit(r.amount, 0).seller, "seller got the extra");
  assert.equal(wsol(r.buyer.publicKey), EXTRA);
  const a = newDeal(); donate(a, EXTRA);
  send([a.seller], [E.markDeliveredIx(PID, a.seller.publicKey, a.deal)]);
  send([a.buyer], [E.openDisputeIx(PID, a.buyer.publicKey, a.deal)]);
  send([a.arb], E.resolveIxs(PID, FEE, a.arb.publicKey, a.deal, dealOf(a), 3000));
  const p = E.previewSplit(a.amount, 3000, 500);
  assert.equal(wsol(a.arb.publicKey), p.arbitrator, "arbitrator fee is on the deal amount only, not the extra");
  assert.equal(wsol(a.buyer.publicKey), p.buyer + EXTRA);
  assert.equal(wsol(a.seller.publicKey), p.seller);
});

step("tiny amounts: every settlement path pays out exactly the deal amount, with no rounding loss or overflow", () => {
  for (const amount of [1n, 2n, 3n, 7n, 133n, 134n, 9_999n, 10_001n]) {
    for (const [kind, bps] of [["release", 0], ["cancel_by_seller", 0], ["accept_split", 3333], ["resolve", 0], ["resolve", 3333], ["resolve", 10000]]) {
      const x = newDeal({ amount, arbFee: 1000 });
      const fee0 = wsol(FEE);
      if (kind === "accept_split") {
        send([x.seller], [E.proposeSplitIx(PID, x.seller.publicKey, x.deal, bps)]);
        send([x.buyer], E.settleIxs(PID, FEE, "accept_split", x.buyer.publicKey, x.deal, dealOf(x), bps));
      } else if (kind === "resolve") {
        send([x.seller], [E.markDeliveredIx(PID, x.seller.publicKey, x.deal)]);
        send([x.buyer], [E.openDisputeIx(PID, x.buyer.publicKey, x.deal)]);
        send([x.arb], E.resolveIxs(PID, FEE, x.arb.publicKey, x.deal, dealOf(x), bps));
      } else {
        send([kind === "release" ? x.buyer : x.seller], E.settleIxs(PID, FEE, kind, (kind === "release" ? x.buyer : x.seller).publicKey, x.deal, dealOf(x)));
      }
      const paid = wsol(x.buyer.publicKey) + wsol(x.seller.publicKey) + wsol(x.arb.publicKey) + (wsol(FEE) - fee0);
      assert.equal(paid, amount, `${kind} ${bps} on ${amount}: paid ${paid}`);
      const expected = kind === "cancel_by_seller" ? E.previewSplit(amount, 10000) : E.previewSplit(amount, bps, kind === "resolve" ? 1000 : null);
      assert.equal(wsol(x.buyer.publicKey), expected.buyer, `${kind} ${bps} on ${amount}: buyer`);
      assert.equal(account(x.deal), null);
    }
  }
});

step("a zero amount is refused", () => {
  const buyer = kp(), seller = kp(), arb = kp();
  const { ixs } = consentedCreate(PID, { buyer: buyer.publicKey, seller: seller.publicKey, arbitrator: arb.publicKey,
    mint: E.WSOL_MINT, dealId: nextId++, amount: 0n, deliveryPeriod: 7 * DAY, reviewPeriod: E.DEFAULT_REVIEW_PERIOD,
    arbitrationWindow: 14 * DAY, arbitratorFeeBps: 300, fallbackBuyerBps: 5000, termsHash: new Uint8Array(32), consentExpires: now() + 3600 }, seller, arb);
  send([buyer], E.wrapSolIxs(buyer.publicKey, 1n));
  try { send([buyer], ixs); assert.fail("accepted"); } catch (e) { assert.equal(e.code, errCode.ZeroAmount, e.message); }
});

console.log(`\nedge-cases: ${passed} passed`);
