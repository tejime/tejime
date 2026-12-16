// Checks the JS client against the real program layout (IDL + Rust fixtures).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Buffer } from "buffer";
import { PublicKey } from "@solana/web3.js";
import * as E from "../web/escrow-client.js";
import { CONFIG } from "../web/config.js";

const idl = JSON.parse(readFileSync(new URL("../../idl.json", import.meta.url)));
for (const ix of idl.instructions) {
  assert.ok(E.IX[ix.name], "missing ix " + ix.name);
  assert.deepEqual([...E.IX[ix.name]], ix.discriminator, ix.name);
}
const fx = JSON.parse(readFileSync(new URL("./fixtures.json", import.meta.url)));
const pk = (n) => new PublicKey(new Uint8Array(32).fill(n));

const d = E.decodeDeal(Buffer.from(fx.deal, "hex"));
assert.equal(d.dealId, 42n);
assert.ok(d.buyer.equals(pk(1)) && d.seller.equals(pk(2)) && d.arbitrator.equals(pk(5)) && d.mint.equals(pk(3)));
assert.equal(d.amount, 500_000_000n);
assert.equal(d.arbitratorFeeBps, 300);
assert.equal(d.fallbackBuyerBps, 5000);
assert.equal(d.arbitrationWindow, 1_209_600);
assert.equal(d.disputeOpenedAt, 1_700_800_000);
assert.equal(d.state, "Disputed");
assert.ok(d.proposedBy.equals(pk(2)));
assert.equal(d.proposedBuyerBps, 7000);

const line = (h) => "Program data: " + Buffer.from(h, "hex").toString("base64");
const PID = CONFIG.programId;
const EVIL = "Evi1111111111111111111111111111111111111111";
const TOK = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const frame = (id, depth, body) => [`Program ${id} invoke [${depth}]`, ...body, `Program ${id} success`];
const [c, s, p] = E.parseEvents(frame(PID, 1, ["Program log: x", line(fx.created), line(fx.settled), line(fx.proposed)]), PID);

// Fake events: written by another program, by a program Tejime called, by a
// program that merely lists Tejime, after Tejime returned, or truncated/garbled.
const spoofs = [
  frame(EVIL, 1, [line(fx.created)]),                                        // other top-level program
  frame(PID, 1, frame(EVIL, 2, [line(fx.settled)])),                          // CPI child of Tejime
  frame(EVIL, 1, frame(PID, 2, []).concat([line(fx.settled)])),               // after Tejime returned to caller
  [line(fx.created)],                                                         // no frame at all
  frame(PID, 1, ["Program log: Program data: " + line(fx.created).slice(14)]), // log text pretending
  frame(PID, 1, [line(fx.created.slice(0, -2))]),                              // truncated event
  frame(PID, 1, [line(fx.created + "00")]),                                    // extra bytes
  frame(PID, 1, ["Program data: !!!notbase64"]),                               // garbage
  frame(PID, 1, ["Log truncated", line(fx.created)]),                          // after truncation
];
for (const logs of spoofs) assert.deepEqual(E.parseEvents(logs, PID), [], "spoofed event accepted: " + JSON.stringify(logs));
// A genuine event after a CPI child returns is still read.
assert.equal(E.parseEvents(frame(PID, 1, [...frame(TOK, 2, []), line(fx.proposed)]), PID).length, 1);
assert.throws(() => E.parseEvents([], undefined));
assert.equal(c.name, "DealCreated");
assert.equal(c.arbitrator, pk(5).toBase58());
assert.equal(c.fallbackBuyerBps, 5000);
assert.equal(c.termsHash, "09".repeat(32));
assert.equal(s.name, "DealSettled");
assert.equal(s.kind, "arbitrated");
assert.deepEqual([s.toBuyer, s.toSeller, s.toArbitrator, s.softwareFee], [1n, 2n, 3n, 4n]);
assert.equal(p.name, "SplitProposed");
assert.equal(p.buyerBps, 7000);
assert.equal(p.expiresAt, 1_701_454_800);

// Split previews match the Rust unit tests.
const AMT = 1_000_000_000n;
assert.deepEqual(E.previewSplit(AMT, 0), { buyer: 0n, seller: 992_500_000n, arbitrator: 0n, fee: 7_500_000n });
assert.deepEqual(E.previewSplit(AMT, 7000), { buyer: 700_000_000n, seller: 297_750_000n, arbitrator: 0n, fee: 2_250_000n });
assert.deepEqual(E.previewSplit(AMT, 3000, 500), { buyer: 285_000_000n, seller: 660_012_500n, arbitrator: 50_000_000n, fee: 4_987_500n });
assert.deepEqual(E.previewSplit(AMT, 10000, 500), { buyer: 950_000_000n, seller: 0n, arbitrator: 50_000_000n, fee: 0n });
assert.deepEqual(E.previewSplit(AMT, 0, 500), { buyer: 0n, seller: 942_875_000n, arbitrator: 50_000_000n, fee: 7_125_000n });
assert.deepEqual(E.previewSplit(AMT, 5000, 500), { buyer: 475_000_000n, seller: 471_437_500n, arbitrator: 50_000_000n, fee: 3_562_500n });

// Account lists match the IDL order and length.
const prog = new PublicKey(CONFIG.programId);
const { ix } = E.createDealIx(prog, { buyer: pk(1), seller: pk(2), arbitrator: pk(5), mint: E.WSOL_MINT, dealId: 1n,
  amount: 5n, deliveryPeriod: 3600, reviewPeriod: 3600, arbitrationWindow: 86400, arbitratorFeeBps: 300,
  fallbackBuyerBps: 5000, termsHash: new Uint8Array(32), consentExpires: 10 });
assert.equal(ix.data.length, 8 + 8 + 8 + 8 + 8 + 8 + 2 + 2 + 32 + 8);
const idlCreate = idl.instructions.find((i) => i.name === "create_deal");
assert.equal(ix.keys.length, idlCreate.accounts.length);
assert.deepEqual(idlCreate.args.map((a) => a.name), ["deal_id", "amount", "delivery_period", "review_period",
  "arbitration_window", "arbitrator_fee_bps", "fallback_buyer_bps", "terms_hash", "consent_expires"]);
assert.ok(ix.keys.at(-1).pubkey.equals(E.SYSVAR_INSTRUCTIONS));
const dd = { ...d, mint: E.WSOL_MINT };
const st = E.settleIxs(prog, pk(9), "accept_split", pk(2), pk(7), dd, 7000).at(-1);
assert.equal(st.keys.length, 10);
assert.equal(st.data.length, 10);
const rs = E.resolveIxs(prog, pk(9), pk(5), pk(7), dd, 3000).at(-1);
assert.equal(rs.keys.length, 12);
console.log("selftest: all checks passed");

// Deal-account verification: only a program-owned, exact-size account at its own PDA passes.
{
  const { PublicKey } = await import("@solana/web3.js");
  const data = Buffer.from(fx.deal, "hex");
  const pid = new PublicKey(PID);
  const real = E.dealPda(pid, d.buyer, d.dealId);
  const ok = { owner: pid, data };
  assert.equal(E.verifyDealAccount(ok, real, pid).state, "Disputed");
  assert.throws(() => E.verifyDealAccount(null, real, pid));
  assert.throws(() => E.verifyDealAccount({ owner: new PublicKey(TOK), data }, real, pid), /owner/);
  assert.throws(() => E.verifyDealAccount(ok, new PublicKey(EVIL), pid), /program address/);
  assert.throws(() => E.verifyDealAccount({ owner: pid, data: Buffer.concat([data, Buffer.alloc(1)]) }, real, pid), /size/);
  const bad = Buffer.from(data); bad[8 + 8 + 128 + 8] = 0xff; bad[8 + 8 + 128 + 9] = 0xff; // arbitrator fee 65535 bps
  assert.throws(() => E.verifyDealAccount({ owner: pid, data: bad }, real, pid), /range/);
}
console.log("selftest: deal-account verification passed");

// Consent digest and message: must match the program byte for byte (fixtures from Rust).
{
  const { PublicKey } = await import("@solana/web3.js");
  const pk = (n) => new PublicKey(new Uint8Array(32).fill(n));
  const digest = E.consentDigest({ program: pk(8), deal: pk(7), buyer: pk(1), seller: pk(2), arbitrator: pk(5), mint: pk(3),
    amount: 500_000_000n, deliveryPeriod: 604_800, reviewPeriod: 259_200, arbitrationWindow: 1_209_600,
    arbitratorFeeBps: 300, fallbackBuyerBps: 5000, termsHash: new Uint8Array(32).fill(9), consentExpires: 1_700_259_200 });
  assert.equal(E.toHex(digest), fx.consentDigest);
  assert.equal(Buffer.from(E.consentMessage("seller", digest, 1_700_259_200)).toString("hex"), fx.consentMessage);
}
console.log("selftest: consent digest and message match the program");

// Evidence fields, new events and amendment signing (fixtures from Rust).
{
  assert.equal(d.deliveryEvidence, "04".repeat(32));
  assert.equal(d.disputeEvidence, "06".repeat(32));
  assert.equal(d.amendCount, 3);
  const [dl, dp, am] = E.parseEvents(frame(PID, 1, [line(fx.delivered), line(fx.disputed), line(fx.amended)]), PID);
  assert.equal(dl.name, "DealDelivered"); assert.equal(dl.evidenceHash, "04".repeat(32)); assert.equal(dl.reviewDeadline, 1_700_900_000);
  assert.equal(dp.name, "DisputeOpened"); assert.equal(dp.evidenceHash, "06".repeat(32)); assert.equal(dp.opener, pk(1).toBase58());
  assert.equal(am.name, "DealAmended"); assert.equal(am.amendCount, 4); assert.equal(am.state, "Delivered");
  assert.equal(am.arbitrator, pk(9).toBase58()); assert.equal(am.extendBy, 86_400); assert.equal(am.newDeadline, 1_700_986_400);
  const digest = E.amendDigest({ program: pk(8), deal: pk(7), amendCount: 3, state: "Delivered", newArbitrator: pk(9),
    extendBy: 86_400, consentExpires: 1_700_259_200 });
  assert.equal(E.toHex(digest), fx.amendDigest);
  assert.equal(Buffer.from(E.amendMessage("buyer", digest, 1_700_259_200)).toString("hex"), fx.amendMessage);
  const deal = { buyer: pk(1), seller: pk(2), arbitrator: pk(5) };
  assert.deepEqual(E.amendSigners(deal, pk(1), pk(5)), [{ role: "seller", key: pk(2).toBase58() }]);
  assert.deepEqual(E.amendSigners(deal, pk(2), pk(9)).map((x) => x.role), ["buyer", "arbitrator"]);
  assert.throws(() => E.amendSigners(deal, pk(5), pk(5)));
  assert.throws(() => E.markDeliveredIx(pk(8), pk(2), pk(7), new Uint8Array(31)));
  assert.equal(E.markDeliveredIx(pk(8), pk(2), pk(7)).data.length, 40);
}
console.log("selftest: evidence, amendments and new events match the program");
