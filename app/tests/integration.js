// End-to-end tests against a local validator running the compiled program.
//   solana-test-validator --reset --bpf-program <PROGRAM_ID> target/deploy/escrow.so
//   node tests/integration.js
import assert from "node:assert/strict";
import { Buffer } from "buffer";
import {
  Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction,
  sendAndConfirmTransaction, LAMPORTS_PER_SOL,
} from "@solana/web3.js";
import * as E from "../web/escrow-client.js";

const RPC = process.env.RPC || "http://127.0.0.1:8899";
const programId = new PublicKey(CONFIG.programId);
const feeWallet = new PublicKey(CONFIG.feeWallet);
const conn = new Connection(RPC, "confirmed");

const U = (n) => BigInt(Math.round(n * 1e6)); // USDC-style 6 decimals
let passed = 0;

// On devnet, set FUNDER=/path/to/keypair.json to fund test wallets by transfer
// instead of airdrop (public devnet airdrops are rate-limited).
import { readFileSync as _rf } from "node:fs";
import { CONFIG } from "../web/config.js";
import { consentedCreate } from "./consent-helper.js";
const funder = process.env.FUNDER ? Keypair.fromSecretKey(Uint8Array.from(JSON.parse(_rf(process.env.FUNDER)))) : null;
async function fund(kp, sol = 0.3) {
  if (funder) {
    await sendAndConfirmTransaction(conn, new Transaction().add(SystemProgram.transfer({
      fromPubkey: funder.publicKey, toPubkey: kp.publicKey, lamports: Math.round(sol * LAMPORTS_PER_SOL) })), [funder], { commitment: "confirmed" });
    return;
  }
  const sig = await conn.requestAirdrop(kp.publicKey, 5 * LAMPORTS_PER_SOL);
  await conn.confirmTransaction(sig, "confirmed");
}
async function send(signers, ixs) {
  const tx = new Transaction().add(...ixs);
  return sendAndConfirmTransaction(conn, tx, signers, { commitment: "confirmed" });
}
async function bal(owner, mint) {
  try { return BigInt((await conn.getTokenAccountBalance(E.ata(owner, mint))).value.amount); } catch { return 0n; }
}
async function chainNow() {
  return (await conn.getBlockTime(await conn.getSlot())) ?? Math.floor(Date.now() / 1000);
}
async function expectFail(p, code) {
  try { await p; } catch (e) {
    const logs = (e.logs || e.transactionLogs || []).join("\n") + String(e.message);
    if (code && !logs.includes(code)) throw new Error(`expected ${code}, got: ${logs.slice(-400)}`);
    return;
  }
  throw new Error("expected failure, but it succeeded");
}
async function eventsOf(sig) {
  const tx = await conn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
  return E.parseEvents(tx.meta.logMessages, programId);
}
async function test(name, fn) {
  await fn();
  passed++;
  console.log("  ✓", name);
}

// ------------------------------------------------------------ setup

const mintAuth = Keypair.generate();
const buyer = Keypair.generate(), seller = Keypair.generate(), arb = Keypair.generate(), outsider = Keypair.generate();
for (const k of [mintAuth, seller, arb, outsider]) await fund(k);
await fund(buyer, 2);

const mintKp = Keypair.generate();
const mint = mintKp.publicKey;
const rent = await conn.getMinimumBalanceForRentExemption(82);
await send([mintAuth, mintKp], [
  SystemProgram.createAccount({ fromPubkey: mintAuth.publicKey, newAccountPubkey: mint, lamports: rent, space: 82, programId: E.TOKEN_PROGRAM }),
  new TransactionInstruction({ programId: E.TOKEN_PROGRAM, keys: [{ pubkey: mint, isSigner: false, isWritable: true }],
    data: Buffer.concat([Buffer.from([20, 6]), mintAuth.publicKey.toBuffer(), Buffer.from([0])]) }),
]);
const mintTo = (owner, amount) => {
  const amt = Buffer.alloc(8); amt.writeBigUInt64LE(amount);
  return new TransactionInstruction({ programId: E.TOKEN_PROGRAM, keys: [
    { pubkey: mint, isSigner: false, isWritable: true },
    { pubkey: E.ata(owner, mint), isSigner: false, isWritable: true },
    { pubkey: mintAuth.publicKey, isSigner: true, isWritable: false },
  ], data: Buffer.concat([Buffer.from([7]), amt]) });
};
await send([mintAuth], [E.createAtaIdempotentIx(mintAuth.publicKey, buyer.publicKey, mint), mintTo(buyer.publicKey, U(10_000))]);

let nextId = 1n;
async function createDeal(o = {}) {
  const dealId = nextId++;
  const t = await chainNow();
  const p = {
    buyer: buyer.publicKey, seller: seller.publicKey, arbitrator: arb.publicKey, mint, dealId,
    amount: U(1000), deliveryPeriod: 7 * 86400, reviewPeriod: 3600, arbitrationWindow: 86400,
    arbitratorFeeBps: 500, fallbackBuyerBps: 5000, termsHash: new Uint8Array(32).fill(7), consentExpires: t + 3600, ...o,
  };
  // Parties changed for a negative test: the program rejects those before it looks for consent.
  const c = consentedCreate(programId, p, seller, arb);
  const { deal } = c;
  const sig = await send([buyer], o.seller || o.arbitrator ? [c.ix] : c.ixs);
  return { deal, sig };
}
const getDeal = async (deal) => E.decodeDeal((await conn.getAccountInfo(deal)).data);
const settle = async (kp, name, deal, bps) =>
  send([kp], E.settleIxs(programId, feeWallet, name, kp.publicKey, deal, await getDeal(deal), bps));
const deliver = (deal) => send([seller], [E.markDeliveredIx(programId, seller.publicKey, deal)]);
const dispute = (kp, deal) => send([kp], [E.openDisputeIx(programId, kp.publicKey, deal)]);
const propose = (kp, deal, bps) => send([kp], [E.proposeSplitIx(programId, kp.publicKey, deal, bps)]);

async function snapshot() {
  return { b: await bal(buyer.publicKey, mint), s: await bal(seller.publicKey, mint),
           a: await bal(arb.publicKey, mint), f: await bal(feeWallet, mint) };
}
const diff = (x, y) => ({ b: y.b - x.b, s: y.s - x.s, a: y.a - x.a, f: y.f - x.f });

console.log("Running against", RPC);

// ------------------------------------------------------------ happy paths

await test("create → deliver → release pays seller minus 0.75%", async () => {
  const before = await snapshot();
  const { deal, sig } = await createDeal();
  const ev = (await eventsOf(sig))[0];
  assert.equal(ev.name, "DealCreated");
  assert.equal(ev.arbitrator, arb.publicKey.toBase58());
  assert.equal((await getDeal(deal)).state, "Funded");
  await deliver(deal);
  assert.equal((await getDeal(deal)).state, "Delivered");
  const rsig = await settle(buyer, "release", deal);
  const settled = (await eventsOf(rsig)).find((e) => e.name === "DealSettled");
  assert.equal(settled.kind, "released");
  assert.deepEqual(diff(before, await snapshot()), { b: -U(1000), s: U(992.5), a: 0n, f: U(7.5) });
  assert.equal(await conn.getAccountInfo(deal), null, "deal account closed");
  assert.equal(await conn.getAccountInfo(E.vaultPda(programId, deal)), null, "vault closed");
});

await test("seller cancel refunds 100%, no fee", async () => {
  const before = await snapshot();
  const { deal } = await createDeal();
  await settle(seller, "cancel_by_seller", deal);
  assert.deepEqual(diff(before, await snapshot()), { b: 0n, s: 0n, a: 0n, f: 0n });
});

await test("mutual split during a dispute (70/30), no arbitrator fee", async () => {
  const before = await snapshot();
  const { deal } = await createDeal();
  await deliver(deal);
  await dispute(buyer, deal);
  await propose(seller, deal, 7000);
  const sig = await settle(buyer, "accept_split", deal, 7000);
  assert.equal((await eventsOf(sig)).find((e) => e.name === "DealSettled").kind, "mutual");
  assert.deepEqual(diff(before, await snapshot()), { b: -U(300), s: U(297.75), a: 0n, f: U(2.25) });
});

await test("arbitrator resolves 30/70; 5% fee comes off the top and goes to the arbitrator", async () => {
  const before = await snapshot();
  const { deal } = await createDeal();
  await deliver(deal);
  await dispute(seller, deal);
  const d = await getDeal(deal);
  const sig = await send([arb], E.resolveIxs(programId, feeWallet, arb.publicKey, deal, d, 3000));
  const s = (await eventsOf(sig)).find((e) => e.name === "DealSettled");
  assert.equal(s.kind, "arbitrated");
  assert.equal(s.toArbitrator, U(50));
  // 50 to the arbitrator; of the other 950, 30% (285) to the buyer, 665 to the seller minus 0.75%
  assert.deepEqual(diff(before, await snapshot()), { b: -U(715), s: U(660.0125), a: U(50), f: U(4.9875) });
});

// (Refund after the deadline, claim after review and fallback succeeding are
// tested with a moved clock in tests/timeline.js.)
await test("delivery deadline must be 1 hour to 180 days out; refund refused before it", async () => {
  await expectFail(createDeal({ deliveryPeriod: 30 }), "BadDeadline");
  await expectFail(createDeal({ deliveryPeriod: 200 * 86400 }), "BadDeadline");
  const { deal } = await createDeal();
  await expectFail(settle(buyer, "refund_after_deadline", deal), "DeadlineNotPassed");
});

// ------------------------------------------------------------ guardrails

await test("arbitrator can't be the buyer or seller", async () => {
  await expectFail(createDeal({ arbitrator: buyer.publicKey }), "BadArbitrator");
  await expectFail(createDeal({ arbitrator: seller.publicKey }), "BadArbitrator");
});

await test("arbitrator fee above 10% is rejected", async () => {
  await expectFail(createDeal({ arbitratorFeeBps: 1001 }), "FeeTooHigh");
});

await test("only the buyer can release; outsiders and the arbitrator can't", async () => {
  const { deal } = await createDeal();
  await expectFail(settle(seller, "release", deal), "Unauthorized");
  await expectFail(settle(arb, "release", deal), "Unauthorized");
  await expectFail(settle(outsider, "release", deal), "Unauthorized");
  await settle(seller, "cancel_by_seller", deal);
});

await test("no dispute before delivery; arbitrator can't act without a dispute", async () => {
  const { deal } = await createDeal();
  await expectFail(dispute(buyer, deal), "WrongState");
  const d = await getDeal(deal);
  await expectFail(send([arb], E.resolveIxs(programId, feeWallet, arb.publicKey, deal, d, 10000)), "WrongState");
  await settle(seller, "cancel_by_seller", deal);
});

await test("only the chosen arbitrator can resolve", async () => {
  const { deal } = await createDeal();
  await deliver(deal);
  await dispute(buyer, deal);
  const d = await getDeal(deal);
  await expectFail(send([outsider], E.resolveIxs(programId, feeWallet, outsider.publicKey, deal, d, 10000)), "Unauthorized");
  await expectFail(settle(seller, "cancel_by_seller", deal), "WrongState"); // no cancel mid-dispute
  await send([arb], E.resolveIxs(programId, feeWallet, arb.publicKey, deal, await getDeal(deal), 10000));
});

await test("split proposals: can't accept your own, can't accept a changed one", async () => {
  const { deal } = await createDeal();
  await expectFail(settle(buyer, "accept_split", deal, 5000), "NoProposal");
  await propose(buyer, deal, 9000);
  await expectFail(settle(buyer, "accept_split", deal, 9000), "NoProposal");
  await expectFail(settle(seller, "accept_split", deal, 5000), "ProposalChanged");
  await settle(seller, "cancel_by_seller", deal);
});

await test("fallback isn't available while the arbitrator's window is open", async () => {
  const { deal } = await createDeal();
  await deliver(deal);
  await dispute(buyer, deal);
  await expectFail(settle(buyer, "fallback_settle", deal), "ArbitrationWindowOpen");
  await expectFail(settle(seller, "cancel_by_seller", deal), "WrongState"); // no cancel mid-dispute
  await send([arb], E.resolveIxs(programId, feeWallet, arb.publicKey, deal, await getDeal(deal), 10000));
});

await test("claim isn't available during the review window", async () => {
  const { deal } = await createDeal();
  await deliver(deal);
  await expectFail(settle(seller, "claim_after_review", deal), "ReviewWindowOpen");
  await settle(seller, "cancel_by_seller", deal);
});

await test("fee can only go to the fixed fee wallet", async () => {
  const { deal } = await createDeal();
  await deliver(deal);
  const d = await getDeal(deal);
  const ixs = E.settleIxs(programId, outsider.publicKey, "release", buyer.publicKey, deal, d);
  await expectFail(send([buyer], ixs), "ConstraintTokenOwner");
  await settle(seller, "cancel_by_seller", deal);
});

await test("SOL deal: auto-wrap on funding, seller unwraps to plain SOL", async () => {
  const lamports = 1_000_000_000n; // 1 SOL
  const t = await chainNow();
  const { ixs, deal } = consentedCreate(programId, { buyer: buyer.publicKey, seller: seller.publicKey, arbitrator: arb.publicKey,
    mint: E.WSOL_MINT, dealId: nextId++, amount: lamports, deliveryPeriod: 86400, reviewPeriod: 3600,
    arbitrationWindow: 86400, arbitratorFeeBps: 0, fallbackBuyerBps: 5000, termsHash: new Uint8Array(32), consentExpires: t + 3600 }, seller, arb);
  await send([buyer], E.wrapSolIxs(buyer.publicKey, lamports));
  await send([buyer], ixs);
  const sBefore = await conn.getBalance(seller.publicKey);
  await send([buyer], E.settleIxs(programId, feeWallet, "release", buyer.publicKey, deal, await getDeal(deal)));
  assert.equal(await bal(seller.publicKey, E.WSOL_MINT), 992_500_000n);
  await send([seller], [E.unwrapSolIx(seller.publicKey)]);
  const gained = (await conn.getBalance(seller.publicKey)) - sBefore;
  assert.ok(gained > 992_000_000, "seller received ~0.9925 SOL as plain SOL");
});

console.log(`\n${passed} integration tests passed`);
