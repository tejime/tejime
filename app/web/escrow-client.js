// Shared client for the deal settlement program. Works in Node (bot) and in the
// browser (signing page, via the import map in web/index.html).
import { Buffer } from "buffer";
import { Ed25519Program,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";
import { sha256 } from "@noble/hashes/sha256";

export const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const ATA_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const WSOL_MINT = new PublicKey("So11111111111111111111111111111111111111112");

export const TOKENS = {
  devnet: {
    USDC: { mint: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU", decimals: 6 },
    SOL: { mint: WSOL_MINT.toBase58(), decimals: 9 },
  },
  mainnet: {
    USDC: { mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", decimals: 6 },
    SOL: { mint: WSOL_MINT.toBase58(), decimals: 9 },
  },
};

export const STATES = ["Funded", "Delivered", "Disputed"];
export const SETTLE_KINDS = ["released", "refunded", "mutual", "arbitrated", "fallback"];
export const DEFAULT_REVIEW_PERIOD = 72 * 60 * 60; // 72h
export const FEE_BPS = 75; // must match the program constant

const enc = new TextEncoder();
const disc = (s) => sha256(enc.encode(s)).slice(0, 8);
const hex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, "0")).join("");

export const IX = Object.fromEntries(
  [
    "create_deal", "mark_delivered", "open_dispute", "propose_split", "revoke_split",
    "release", "claim_after_review", "refund_after_deadline", "cancel_by_seller",
    "accept_split", "resolve_dispute", "fallback_settle", "amend_deal",
  ].map((n) => [n, disc(`global:${n}`)])
);
const EVENT_NAMES = ["DealCreated", "DealDelivered", "DisputeOpened", "SplitProposed", "SplitRevoked", "ArbitratorPaid", "DealSettled", "DealAmended"];
const EVENT_BY_DISC = Object.fromEntries(EVENT_NAMES.map((n) => [hex(disc(`event:${n}`)), n]));
const DEAL_DISC = hex(disc("account:Deal"));

// ------------------------------------------------------------ byte helpers

class W {
  constructor() { this.parts = []; }
  bytes(u8) { this.parts.push(Uint8Array.from(u8)); return this; }
  u16(v) { if (!Number.isInteger(v) || v < 0 || v > 0xffff) throw new Error("u16 out of range"); const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, v, true); return this.bytes(b); }
  u64(v) { if (BigInt(v) < 0n || BigInt(v) >= 2n ** 64n) throw new Error("u64 out of range"); const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(v), true); return this.bytes(b); }
  i64(v) { const b = new Uint8Array(8); new DataView(b.buffer).setBigInt64(0, BigInt(v), true); return this.bytes(b); }
  done() {
    const out = new Uint8Array(this.parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of this.parts) { out.set(p, o); o += p.length; }
    return Buffer.from(out);
  }
}

class R {
  constructor(u8) { this.u8 = u8; this.dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength); this.o = 0; }
  skip(n) { this.o += n; return this; }
  pk() { const v = new PublicKey(this.u8.slice(this.o, this.o + 32)); this.o += 32; return v; }
  bytes(n) { const v = this.u8.slice(this.o, this.o + n); this.o += n; return v; }
  u8_() { return this.u8[this.o++]; }
  u16() { const v = this.dv.getUint16(this.o, true); this.o += 2; return v; }
  u64() { const v = this.dv.getBigUint64(this.o, true); this.o += 8; return v; }
  i64() { const v = this.dv.getBigInt64(this.o, true); this.o += 8; return Number(v); }
}

// -------------------------------------------------------------------- PDAs

export function dealPda(programId, buyer, dealId) {
  const id = new W().u64(dealId).done();
  return PublicKey.findProgramAddressSync([Buffer.from("deal"), buyer.toBuffer(), id], programId)[0];
}
export function vaultPda(programId, deal) {
  return PublicKey.findProgramAddressSync([Buffer.from("vault"), deal.toBuffer()], programId)[0];
}
export function ata(owner, mint) {
  return PublicKey.findProgramAddressSync(
    [owner.toBuffer(), TOKEN_PROGRAM.toBuffer(), mint.toBuffer()],
    ATA_PROGRAM
  )[0];
}

// Creates the token account only if missing (safe to always include).
export function createAtaIdempotentIx(payer, owner, mint) {
  return new TransactionInstruction({
    programId: ATA_PROGRAM,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: ata(owner, mint), isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: TOKEN_PROGRAM, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([1]),
  });
}

// Wrap SOL: send lamports to the wSOL account, then SyncNative.
export function wrapSolIxs(owner, lamports) {
  const acct = ata(owner, WSOL_MINT);
  return [
    createAtaIdempotentIx(owner, owner, WSOL_MINT),
    SystemProgram.transfer({ fromPubkey: owner, toPubkey: acct, lamports: BigInt(lamports) }),
    new TransactionInstruction({
      programId: TOKEN_PROGRAM,
      keys: [{ pubkey: acct, isSigner: false, isWritable: true }],
      data: Buffer.from([17]),
    }),
  ];
}

// Close a wSOL account to get plain SOL back.
export function unwrapSolIx(owner) {
  return new TransactionInstruction({
    programId: TOKEN_PROGRAM,
    keys: [
      { pubkey: ata(owner, WSOL_MINT), isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: true, isWritable: false },
    ],
    data: Buffer.from([9]),
  });
}

// ------------------------------------------------------------ instructions

/**
 * create_deal. `deliveryPeriod` is seconds after funding. `consentExpires`
 * is the unix time the seller's and arbitrator's signed consents expire; the
 * transaction must also carry those signatures (consentIxs) before this.
 */
export function createDealIx(programId, p) {
  const { buyer, seller, arbitrator, mint, dealId, amount, deliveryPeriod, reviewPeriod,
          arbitrationWindow, arbitratorFeeBps, fallbackBuyerBps, termsHash, consentExpires } = p;
  const deal = dealPda(programId, buyer, dealId);
  const data = new W()
    .bytes(IX.create_deal)
    .u64(dealId).u64(amount).i64(deliveryPeriod).i64(reviewPeriod).i64(arbitrationWindow)
    .u16(arbitratorFeeBps).u16(fallbackBuyerBps).bytes(termsHash).i64(consentExpires)
    .done();
  return {
    deal,
    ix: new TransactionInstruction({
      programId,
      keys: [
        { pubkey: buyer, isSigner: true, isWritable: true },
        { pubkey: seller, isSigner: false, isWritable: false },
        { pubkey: arbitrator, isSigner: false, isWritable: false },
        { pubkey: mint, isSigner: false, isWritable: false },
        { pubkey: deal, isSigner: false, isWritable: true },
        { pubkey: vaultPda(programId, deal), isSigner: false, isWritable: true },
        { pubkey: ata(buyer, mint), isSigner: false, isWritable: true },
        { pubkey: TOKEN_PROGRAM, isSigner: false, isWritable: false },
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        { pubkey: SYSVAR_INSTRUCTIONS, isSigner: false, isWritable: false },
      ],
      data,
    }),
  };
}

// --------------------------------------------------------------- consent

export const SYSVAR_INSTRUCTIONS = new PublicKey("Sysvar1nstructions1111111111111111111111111");
const CONSENT_DOMAIN = enc.encode("tejime-consent-v1");
const le = (bits, v) => { const b = new Uint8Array(bits / 8); const dv = new DataView(b.buffer);
  if (bits === 16) dv.setUint16(0, v, true); else dv.setBigInt64(0, BigInt(v), true); return b; };
const leU64 = (v) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(v), true); return b; };

/** Mirrors the program's consent_digest: everything a consent covers. */
export function consentDigest(t) {
  const pk = (x) => new PublicKey(x).toBytes();
  const parts = [CONSENT_DOMAIN, pk(t.program), pk(t.deal), pk(t.buyer), pk(t.seller), pk(t.arbitrator), pk(t.mint),
    leU64(t.amount), le(64, t.deliveryPeriod), le(64, t.reviewPeriod), le(64, t.arbitrationWindow),
    le(16, t.arbitratorFeeBps), le(16, t.fallbackBuyerBps), Uint8Array.from(t.termsHash), le(64, t.consentExpires)];
  const all = new Uint8Array(parts.reduce((n, x) => n + x.length, 0));
  let o = 0; for (const x of parts) { all.set(x, o); o += x.length; }
  return sha256(all);
}

/** Mirrors the program's consent_message: the exact text a party signs. */
export function consentMessage(role, digest, expires) {
  return `Tejime deal consent v1\nRole: ${role}\nDeal digest: ${hex(digest)}\nValid until (unix): ${expires}`;
}

/** The consent terms for a funding link, as the program will rebuild them. */
export function consentTermsFor(programId, params, tokens) {
  const t = tokens[params.token];
  return {
    program: new PublicKey(programId), deal: dealPda(new PublicKey(programId), new PublicKey(params.buyer), BigInt(params.dealId)),
    buyer: params.buyer, seller: params.seller, arbitrator: params.arbitrator, mint: t.mint,
    amount: toBaseUnits(params.amount, t.decimals), deliveryPeriod: params.days * 86400, reviewPeriod: DEFAULT_REVIEW_PERIOD,
    arbitrationWindow: params.windowDays * 86400, arbitratorFeeBps: params.arbFeeBps, fallbackBuyerBps: params.fallbackBps,
    termsHash: termsHash(params), consentExpires: params.expires,
  };
}

/** Ed25519 signature-check instructions carrying the seller's and arbitrator's consents. */
export function consentIxs(digest, expires, { seller, sellerSig, arbitrator, arbitratorSig }) {
  return [["seller", seller, sellerSig], ["arbitrator", arbitrator, arbitratorSig]].map(([role, key, sig]) =>
    Ed25519Program.createInstructionWithPublicKey({
      publicKey: new PublicKey(key).toBytes(),
      message: enc.encode(consentMessage(role, digest, expires)),
      signature: Uint8Array.from(sig),
    }));
}

function partyIx(programId, name, signer, deal, data = IX[name]) {
  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: signer, isSigner: true, isWritable: false },
      { pubkey: deal, isSigner: false, isWritable: true },
    ],
    data: Buffer.from(data),
  });
}
export const NO_EVIDENCE = new Uint8Array(32);
const ev32 = (h) => { const u = h ? Uint8Array.from(h) : NO_EVIDENCE; if (u.length !== 32) throw new Error("evidence hash must be 32 bytes"); return u; };
/** `evidenceHash`: optional 32-byte fingerprint (e.g. sha256 of a file); omit for none. */
export const markDeliveredIx = (p, seller, deal, evidenceHash) =>
  partyIx(p, "mark_delivered", seller, deal, new W().bytes(IX.mark_delivered).bytes(ev32(evidenceHash)).done());
export const openDisputeIx = (p, caller, deal, evidenceHash) =>
  partyIx(p, "open_dispute", caller, deal, new W().bytes(IX.open_dispute).bytes(ev32(evidenceHash)).done());

// ------------------------------------------------------------- amendments

const AMEND_DOMAIN = enc.encode("tejime-amend-v1");
export const MAX_EXTENSION_DAYS = 180;

/** Mirrors the program's amend_digest. state: "Funded" | "Delivered" | "Disputed" or 0..2. */
export function amendDigest(t) {
  const state = typeof t.state === "number" ? t.state : STATES.indexOf(t.state);
  if (state < 0) throw new Error("bad state");
  const parts = [AMEND_DOMAIN, new PublicKey(t.program).toBytes(), new PublicKey(t.deal).toBytes(), le(16, t.amendCount),
    Uint8Array.of(state), new PublicKey(t.newArbitrator).toBytes(), le(64, t.extendBy), le(64, t.consentExpires)];
  const all = new Uint8Array(parts.reduce((n, x) => n + x.length, 0));
  let o = 0; for (const x of parts) { all.set(x, o); o += x.length; }
  return sha256(all);
}

/** Mirrors the program's amend_message: the exact text a party signs. */
export function amendMessage(role, digest, expires) {
  return `Tejime deal amendment v1\nRole: ${role}\nAmendment digest: ${hex(digest)}\nValid until (unix): ${expires}`;
}

/**
 * The signatures an amendment needs from people other than the caller: the
 * other party, plus the new arbitrator if it changes. [{ role, key }]
 */
export function amendSigners(d, caller, newArbitrator) {
  caller = new PublicKey(caller).toBase58();
  const out = [];
  if (caller === d.buyer.toBase58()) out.push({ role: "seller", key: d.seller.toBase58() });
  else if (caller === d.seller.toBase58()) out.push({ role: "buyer", key: d.buyer.toBase58() });
  else throw new Error("only the buyer or seller can submit an amendment");
  if (new PublicKey(newArbitrator).toBase58() !== d.arbitrator.toBase58()) out.push({ role: "arbitrator", key: new PublicKey(newArbitrator).toBase58() });
  return out;
}

/** amend_deal plus the Ed25519 checks for `sigs`: [{ role, key, sig }]. */
export function amendIxs(programId, caller, dealAddr, digest, { newArbitrator, extendBy, consentExpires }, sigs) {
  const checks = sigs.map(({ role, key, sig }) => Ed25519Program.createInstructionWithPublicKey({
    publicKey: new PublicKey(key).toBytes(),
    message: enc.encode(amendMessage(role, digest, consentExpires)),
    signature: Uint8Array.from(sig),
  }));
  return [...checks, new TransactionInstruction({
    programId,
    keys: [
      { pubkey: caller, isSigner: true, isWritable: false },
      { pubkey: dealAddr, isSigner: false, isWritable: true },
      { pubkey: SYSVAR_INSTRUCTIONS, isSigner: false, isWritable: false },
    ],
    data: new W().bytes(IX.amend_deal).bytes(new PublicKey(newArbitrator).toBytes()).i64(extendBy).i64(consentExpires).done(),
  })];
}
export const revokeSplitIx = (p, caller, deal) => partyIx(p, "revoke_split", caller, deal);
export const proposeSplitIx = (p, caller, deal, buyerBps) =>
  partyIx(p, "propose_split", caller, deal, new W().bytes(IX.propose_split).u16(buyerBps).done());

function settleKeys(programId, feeWallet, caller, dealAddr, d) {
  return [
    { pubkey: caller, isSigner: true, isWritable: true },
    { pubkey: dealAddr, isSigner: false, isWritable: true },
    { pubkey: vaultPda(programId, dealAddr), isSigner: false, isWritable: true },
    { pubkey: d.mint, isSigner: false, isWritable: false },
    { pubkey: d.buyer, isSigner: false, isWritable: true },
    { pubkey: d.seller, isSigner: false, isWritable: false },
    { pubkey: ata(d.buyer, d.mint), isSigner: false, isWritable: true },
    { pubkey: ata(d.seller, d.mint), isSigner: false, isWritable: true },
    { pubkey: ata(feeWallet, d.mint), isSigner: false, isWritable: true },
    { pubkey: TOKEN_PROGRAM, isSigner: false, isWritable: false },
  ];
}
const ataPrereqs = (caller, d, feeWallet) => [
  createAtaIdempotentIx(caller, d.buyer, d.mint),
  createAtaIdempotentIx(caller, d.seller, d.mint),
  createAtaIdempotentIx(caller, feeWallet, d.mint),
];

/**
 * Any action that ends a deal (except arbitration). Includes creating any
 * missing token accounts. name: release | claim_after_review |
 * refund_after_deadline | cancel_by_seller | accept_split | fallback_settle
 */
export function settleIxs(programId, feeWallet, name, caller, dealAddr, d, buyerBps) {
  const w = new W().bytes(IX[name]);
  if (name === "accept_split") w.u16(buyerBps);
  return [
    ...ataPrereqs(caller, d, feeWallet),
    new TransactionInstruction({ programId, keys: settleKeys(programId, feeWallet, caller, dealAddr, d), data: w.done() }),
  ];
}

export function resolveIxs(programId, feeWallet, arbitrator, dealAddr, d, buyerBps) {
  return [
    ...ataPrereqs(arbitrator, d, feeWallet),
    createAtaIdempotentIx(arbitrator, arbitrator, d.mint),
    new TransactionInstruction({
      programId,
      keys: [
        { pubkey: arbitrator, isSigner: true, isWritable: true },
        ...settleKeys(programId, feeWallet, arbitrator, dealAddr, d),
        { pubkey: ata(arbitrator, d.mint), isSigner: false, isWritable: true },
      ],
      data: new W().bytes(IX.resolve_dispute).u16(buyerBps).done(),
    }),
  ];
}

// ---------------------------------------------------------------- decoding

export function decodeDeal(data) {
  const u8 = Uint8Array.from(data);
  if (hex(u8.slice(0, 8)) !== DEAL_DISC) throw new Error("Not a deal account");
  const r = new R(u8).skip(8);
  return {
    dealId: r.u64(), buyer: r.pk(), seller: r.pk(), arbitrator: r.pk(), mint: r.pk(),
    amount: r.u64(), arbitratorFeeBps: r.u16(), fallbackBuyerBps: r.u16(),
    createdAt: r.i64(), deliveryDeadline: r.i64(), reviewPeriod: r.i64(), reviewDeadline: r.i64(),
    arbitrationWindow: r.i64(), disputeOpenedAt: r.i64(), termsHash: hex(r.bytes(32)),
    state: STATES[r.u8_()], proposedBy: r.pk(), proposedBuyerBps: r.u16(), proposedAt: r.i64(),
    bump: r.u8_(), vaultBump: r.u8_(), deliveryEvidence: hex(r.bytes(32)), disputeEvidence: hex(r.bytes(32)),
    amendCount: r.u16(), _size: r.o,
  };
}

/**
 * Parse Tejime events out of a transaction's log lines.
 *
 * Any program can write a "Program data:" line, so a line is only trusted if
 * the runtime's own "Program <id> invoke [n]" / "success" lines show it was
 * written while Tejime itself (not a program it called, and not some other
 * program in the same transaction) was executing. Malformed or wrong-length
 * data is skipped, never thrown.
 */
export function parseEvents(logs, programId) {
  if (!programId) throw new Error("parseEvents needs the program id");
  const pid = programId.toString();
  const out = [];
  const stack = [];
  for (const line of logs || []) {
    let m;
    if ((m = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) invoke \[(\d+)\]$/.exec(line))) {
      stack.length = Math.max(0, Number(m[2]) - 1);
      stack.push(m[1]);
      continue;
    }
    if ((m = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) (success|failed)/.exec(line))) {
      if (stack[stack.length - 1] === m[1]) stack.pop();
      continue;
    }
    if (line === "Log truncated") break; // can't trust frame tracking past this point
    if (!line.startsWith("Program data: ") || stack[stack.length - 1] !== pid) continue;
    try {
      const ev = decodeEvent(Uint8Array.from(Buffer.from(line.slice(14), "base64")));
      if (ev) out.push(ev);
    } catch { /* malformed: ignore */ }
  }
  return out;
}

function decodeEvent(u8) {
  const name = EVENT_BY_DISC[hex(u8.slice(0, 8))];
  if (!name) return null;
  const r = new R(u8).skip(8);
  const deal = r.pk().toBase58();
  let ev;
  switch (name) {
    case "DealCreated":
      ev = { buyer: r.pk().toBase58(), seller: r.pk().toBase58(), arbitrator: r.pk().toBase58(),
             mint: r.pk().toBase58(), amount: r.u64(), arbitratorFeeBps: r.u16(), fallbackBuyerBps: r.u16(),
             deliveryDeadline: r.i64(), termsHash: hex(r.bytes(32)) };
      break;
    case "DealDelivered": ev = { reviewDeadline: r.i64(), evidenceHash: hex(r.bytes(32)) }; break;
    case "DisputeOpened": ev = { opener: r.pk().toBase58(), fallbackAt: r.i64(), evidenceHash: hex(r.bytes(32)) }; break;
    case "DealAmended": {
      const amendCount = r.u16(), state = STATES[r.u8_()];
      if (!state) return null;
      ev = { amendCount, state, arbitrator: r.pk().toBase58(), extendBy: r.i64(), newDeadline: r.i64() };
      break;
    }
    case "SplitProposed": ev = { proposedBy: r.pk().toBase58(), buyerBps: r.u16(), expiresAt: r.i64() }; break;
    case "SplitRevoked": ev = { by: r.pk().toBase58() }; break;
    case "ArbitratorPaid": ev = { amount: r.u64() }; break;
    case "DealSettled": {
      const kind = SETTLE_KINDS[r.u8_()];
      if (!kind) return null;
      ev = { kind, toBuyer: r.u64(), toSeller: r.u64(), toArbitrator: r.u64(), softwareFee: r.u64() };
      break;
    }
  }
  if (r.o !== u8.length) return null; // exact length only
  return { name, deal, ...ev };
}

/**
 * Decode a deal account and check it is genuine: owned by the program, the
 * exact size, stored at the address its own buyer + deal id derive to, and
 * with in-range values. Throws if anything is off.
 */
export function verifyDealAccount(info, address, programId) {
  if (!info) throw new Error("Deal account not found");
  if (!info.owner.equals(new PublicKey(programId))) throw new Error("Deal account has the wrong owner");
  const d = decodeDeal(info.data);
  if (info.data.length !== d._size) throw new Error("Deal account has the wrong size");
  if (!dealPda(new PublicKey(programId), d.buyer, d.dealId).equals(new PublicKey(address))) throw new Error("Deal account is not at its program address");
  if (!d.state || d.arbitratorFeeBps > 1000 || d.fallbackBuyerBps > 10000 || d.proposedBuyerBps > 10000) throw new Error("Deal account has out-of-range values");
  return d;
}

/** Read an SPL token account's mint, owner and amount from raw data. */
export function decodeTokenAccount(info) {
  if (!info || !info.owner.equals(TOKEN_PROGRAM) || info.data.length < 165) throw new Error("Not a token account");
  const r = new R(Uint8Array.from(info.data));
  return { mint: r.pk(), owner: r.pk(), amount: r.u64() };
}

/**
 * Mirrors the program's split math. With `arbFeeBps` (an arbitrator ruling)
 * the arbitrator's fee comes off the top, whatever the split; the rest is
 * split by `buyerBps`. The software fee is charged only on the seller's part.
 */
export function previewSplit(amount, buyerBps, arbFeeBps = null) {
  const bps = (a, b) => (BigInt(a) * BigInt(b)) / 10000n;
  amount = BigInt(amount);
  const arb = arbFeeBps != null ? bps(amount, arbFeeBps) : 0n;
  const rest = amount - arb;
  const buyer = bps(rest, buyerBps), seller = rest - buyer;
  const fee = bps(seller, FEE_BPS);
  return { buyer, seller: seller - fee, arbitrator: arb, fee };
}

/** Rules the program enforces, for display and pre-checks. */
export const PROPOSAL_TTL = 7 * 86400;
export const MAX_DELIVERY_DAYS = 180;

// --------------------------------------------------------------- deal terms

/** Canonical terms hash. Both bot and page compute it the same way. */
/**
 * Hash of everything the parties agreed, stored on-chain with the deal. It
 * binds the buyer's wallet and the link's expiry, so a deal funded from a
 * different wallet or on stale terms can't match.
 */
export function termsHash(t) {
  const canonical = JSON.stringify(["tejime-terms-v2", t.buyer, t.nonce, t.chatId, t.seller, t.arbitrator, t.arbFeeBps,
    t.fallbackBps, t.windowDays, t.token, t.amount, t.days, t.terms, t.dealId, t.expires]);
  return sha256(enc.encode(canonical));
}

/** The exact text a user signs in their wallet to prove they own it. Signing it can't move funds. */
export function walletProofMessage({ userId, wallet, nonce, expires }) {
  return `Tejime wallet check

I own this wallet and link it to Telegram user ${userId}.
Wallet: ${wallet}
Code: ${nonce}
Valid until: ${new Date(expires * 1000).toISOString()}

Signing this message can't move any funds.`;
}

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const LINK_KEYS = ["buyer", "nonce", "chatId", "seller", "arbitrator", "arbFeeBps", "fallbackBps", "windowDays",
  "token", "amount", "days", "terms", "dealId", "expires"];
/**
 * Strictly check a funding-link payload: exact field set, types and ranges.
 * Throws with a reason. Used by both the page and the bot.
 */
export function checkDealParams(p, tokens) {
  const keys = Object.keys(p || {}).sort();
  if (keys.join() !== [...LINK_KEYS].sort().join()) throw new Error("unexpected fields");
  for (const k of ["buyer", "seller", "arbitrator"]) {
    if (typeof p[k] !== "string" || !B58.test(p[k]) || !PublicKey.isOnCurve(new PublicKey(p[k]).toBytes())) throw new Error(k);
  }
  if (new Set([p.buyer, p.seller, p.arbitrator]).size !== 3) throw new Error("parties must differ");
  const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
  if (!int(p.arbFeeBps, 0, 1000) || !int(p.fallbackBps, 0, 10000)) throw new Error("bps");
  if (!int(p.days, 1, 180) || !int(p.windowDays, 1, 90)) throw new Error("days");
  if (!int(p.expires, 1_700_000_000, 4_000_000_000)) throw new Error("expires");
  if (!tokens[p.token]) throw new Error("token");
  if (typeof p.amount !== "string" || !/^\d{1,12}(\.\d{1,9})?$/.test(p.amount)) throw new Error("amount");
  const base = toBaseUnits(p.amount, tokens[p.token].decimals);
  if (base <= 0n || base >= 2n ** 64n) throw new Error("amount");
  if (typeof p.terms !== "string" || p.terms.length < 3 || p.terms.length > 500) throw new Error("terms");
  if (typeof p.nonce !== "string" || !/^[0-9a-f]{16}$/.test(p.nonce)) throw new Error("nonce");
  if (typeof p.chatId !== "string" || !/^-?\d{1,20}$/.test(p.chatId)) throw new Error("chat");
  if (typeof p.dealId !== "string" || !/^\d{1,20}$/.test(p.dealId) || BigInt(p.dealId) >= 2n ** 64n) throw new Error("dealId");
  return p;
}
export const toHex = hex;

export function toBaseUnits(amountStr, decimals) {
  const [w, f = ""] = String(amountStr).split(".");
  if (!/^\d+$/.test(w) || !/^\d*$/.test(f) || f.length > decimals) throw new Error("Bad amount");
  return BigInt(w) * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
}
export function fromBaseUnits(v, decimals) {
  const s = BigInt(v).toString().padStart(decimals + 1, "0");
  const w = s.slice(0, -decimals), f = s.slice(-decimals).replace(/0+$/, "");
  return f ? `${w}.${f}` : w;
}

// ------------------------------------------------------------- lock status

const UPGRADEABLE_LOADER = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
/**
 * Whether the program can still be changed. Until its upgrade authority is
 * removed, whoever holds that key could replace the program and move the
 * funds in every open deal, so deals then depend on trusting that key-holder.
 * Returns { locked, authority } with authority as base58 or null.
 */
export async function programLockStatus(conn, programId) {
  const prog = await conn.getAccountInfo(new PublicKey(programId));
  if (!prog) throw new Error("Program not found");
  if (!prog.owner.equals(UPGRADEABLE_LOADER)) return { locked: true, authority: null }; // non-upgradeable loader
  const data = Uint8Array.from(prog.data);
  if (data[0] !== 2) throw new Error("Unexpected program account");
  const pd = await conn.getAccountInfo(new PublicKey(data.slice(4, 36)));
  if (!pd) throw new Error("Program data not found");
  const d = Uint8Array.from(pd.data);
  if (d[0] !== 3) throw new Error("Unexpected program data account");
  const hasAuthority = d[12] === 1;
  return { locked: !hasAuthority, authority: hasAuthority ? new PublicKey(d.slice(13, 45)).toBase58() : null };
}
