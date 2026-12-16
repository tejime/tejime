// Real (non-localnet) build: deals in any token other than USDC / wrapped SOL
// must be refused, so a buyer can't fund with a token they can freeze or
// pull back (permanent delegate). Run against a local validator.
import assert from "node:assert/strict";
import { Buffer } from "buffer";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction,
  sendAndConfirmTransaction, LAMPORTS_PER_SOL } from "@solana/web3.js";
import * as E from "../web/escrow-client.js";
import { CONFIG } from "../web/config.js";
import { consentedCreate } from "./consent-helper.js";

const conn = new Connection(process.env.RPC || "http://127.0.0.1:8899", "confirmed");
const prog = new PublicKey(CONFIG.programId);
const [buyer, seller, arb, mintKp] = [Keypair.generate(), Keypair.generate(), Keypair.generate(), Keypair.generate()];
for (const k of [buyer]) await conn.confirmTransaction(await conn.requestAirdrop(k.publicKey, 5 * LAMPORTS_PER_SOL), "confirmed");
const send = (s, ixs) => sendAndConfirmTransaction(conn, new Transaction().add(...ixs), s, { commitment: "confirmed" });
const now = await conn.getBlockTime(await conn.getSlot());
const base = { buyer: buyer.publicKey, seller: seller.publicKey, arbitrator: arb.publicKey, amount: 1_000_000n,
  deliveryPeriod: 86400, reviewPeriod: 3600, arbitrationWindow: 86400, arbitratorFeeBps: 300,
  fallbackBuyerBps: 5000, termsHash: new Uint8Array(32), consentExpires: now + 3600 };

// A buyer-made token where the buyer keeps mint and freeze authority.
const mint = mintKp.publicKey;
await send([buyer, mintKp], [
  SystemProgram.createAccount({ fromPubkey: buyer.publicKey, newAccountPubkey: mint,
    lamports: await conn.getMinimumBalanceForRentExemption(82), space: 82, programId: E.TOKEN_PROGRAM }),
  new TransactionInstruction({ programId: E.TOKEN_PROGRAM, keys: [{ pubkey: mint, isSigner: false, isWritable: true }],
    data: Buffer.concat([Buffer.from([20, 6]), buyer.publicKey.toBuffer(), Buffer.from([1]), buyer.publicKey.toBuffer()]) }),
  E.createAtaIdempotentIx(buyer.publicKey, buyer.publicKey, mint),
  new TransactionInstruction({ programId: E.TOKEN_PROGRAM, keys: [
    { pubkey: mint, isSigner: false, isWritable: true },
    { pubkey: E.ata(buyer.publicKey, mint), isSigner: false, isWritable: true },
    { pubkey: buyer.publicKey, isSigner: true, isWritable: false }],
    data: Buffer.concat([Buffer.from([7]), Buffer.from(new BigUint64Array([10_000_000n]).buffer)]) }),
]);

let refused = false;
try { await send([buyer], consentedCreate(prog, { ...base, mint, dealId: 1n }, seller, arb).ixs); }
catch (e) { refused = /MintNotAllowed|0x1784/.test((e.logs || []).join("\n") + e.message); }
assert.ok(refused, "self-made token must be refused");
console.log("  ✓ deal in a buyer-made token (with freeze authority) is refused");

const lamports = 100_000_000n;
await send([buyer], E.wrapSolIxs(buyer.publicKey, lamports));
await send([buyer], consentedCreate(prog, { ...base, mint: E.WSOL_MINT, amount: lamports, dealId: 2n }, seller, arb).ixs);
console.log("  ✓ deal in wrapped SOL still works");
