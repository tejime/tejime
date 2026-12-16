// Behavioural check of the built program for the release in deploy.json, run
// by scripts/release.mjs. Loads target/deploy/escrow.so into LiteSVM at the
// release program ID and checks that it actually:
//   - runs at that address (Anchor refuses if declare_id! differs),
//   - pays the software fee to the release fee wallet,
//   - accepts this cluster's USDC and wrapped SOL,
//   - refuses the other cluster's USDC and any other token.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { LiteSVM } from "litesvm";
import { getTransactionDecoder } from "@solana/kit";
import { Keypair, LAMPORTS_PER_SOL, PublicKey, Transaction } from "@solana/web3.js";
import * as E from "../web/escrow-client.js";
import { consentedCreate } from "./consent-helper.js";

const deploy = JSON.parse(readFileSync(new URL("../../deploy.json", import.meta.url)));
const PID = new PublicKey(deploy.programId), FEE = new PublicKey(deploy.feeWallet);
const USDC = { devnet: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU", mainnet: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" };
const mine = new PublicKey(USDC[deploy.cluster]), theirs = new PublicKey(USDC[deploy.cluster === "mainnet" ? "devnet" : "mainnet"]);
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

const svm = new LiteSVM();
svm.addProgramFromFile(PID.toBase58(), new URL("../../target/deploy/escrow.so", import.meta.url).pathname);

// A mint account: supply, decimals, initialized; no authorities.
const putMint = (pk, decimals, supply = 0n) => {
  const d = new Uint8Array(82); new DataView(d.buffer).setBigUint64(36, supply, true); d[44] = decimals; d[45] = 1;
  svm.setAccount({ address: pk.toBase58(), data: d, executable: false, lamports: 1_000_000_000n, programAddress: TOKEN, space: 82n });
};
// A token account holding `amount` of `mint` for `owner`, at its ATA address.
const putTokens = (owner, mint, amount) => {
  const d = new Uint8Array(165);
  d.set(mint.toBytes(), 0); d.set(owner.toBytes(), 32); new DataView(d.buffer).setBigUint64(64, amount, true); d[108] = 1;
  svm.setAccount({ address: E.ata(owner, mint).toBase58(), data: d, executable: false, lamports: 2_039_280n, programAddress: TOKEN, space: 165n });
};
putMint(E.WSOL_MINT, 9);
const send = (signers, ixs) => {
  svm.expireBlockhash();
  const tx = new Transaction().add(...ixs);
  tx.recentBlockhash = svm.latestBlockhash(); tx.feePayer = signers[0].publicKey; tx.sign(...signers);
  const r = svm.sendTransaction(getTransactionDecoder().decode(tx.serialize()));
  if (r.constructor.name === "FailedTransactionMetadata") throw new Error(r.meta().logs().join("\n"));
};
const kp = () => { const k = Keypair.generate(); svm.airdrop(k.publicKey.toBase58(), BigInt(10 * LAMPORTS_PER_SOL)); return k; };
let id = 1n;
const create = (mint, amount, buyer = kp()) => {
  const seller = kp(), arb = kp();
  const now = Number(svm.getClock().unixTimestamp);
  const { ixs, deal } = consentedCreate(PID, { buyer: buyer.publicKey, seller: seller.publicKey, arbitrator: arb.publicKey, mint,
    dealId: id++, amount, deliveryPeriod: 7 * 86400, reviewPeriod: E.DEFAULT_REVIEW_PERIOD, arbitrationWindow: 14 * 86400,
    arbitratorFeeBps: 300, fallbackBuyerBps: 5000, termsHash: new Uint8Array(32), consentExpires: now + 3600 }, seller, arb);
  return { ixs, deal, buyer, seller };
};
const balance = (owner, mint) => {
  const a = svm.getAccount(E.ata(owner, mint).toBase58());
  return a.exists ? E.decodeTokenAccount({ owner: new PublicKey(a.programAddress), data: Buffer.from(a.data) }).amount : 0n;
};

// 1. Runs at the release address; fee goes to the release fee wallet (wrapped SOL).
{
  const x = create(E.WSOL_MINT, 1_000_000_000n);
  send([x.buyer], [...E.wrapSolIxs(x.buyer.publicKey, 1_000_000_000n), ...x.ixs]);
  const a = svm.getAccount(x.deal.toBase58());
  const d = E.verifyDealAccount({ owner: new PublicKey(a.programAddress), data: Buffer.from(a.data) }, x.deal, PID);
  send([x.buyer], E.settleIxs(PID, FEE, "release", x.buyer.publicKey, x.deal, d));
  assert.equal(balance(FEE, E.WSOL_MINT), E.previewSplit(1_000_000_000n, 0).fee);
  console.log("  ✓ runs at", PID.toBase58(), "and pays the software fee to", FEE.toBase58());
}
// 2. This cluster's USDC works; the other cluster's USDC and a random token are refused.
const tryMint = (mint) => {
  putMint(mint, 6, 1_000_000n);
  const buyer = kp(); putTokens(buyer.publicKey, mint, 1_000_000n);
  const x = create(mint, 1_000_000n, buyer);
  try { send([buyer], x.ixs); return "ok"; } catch (e) { return /MintNotAllowed/.test(e.message) ? "refused" : "error: " + e.message.slice(-300); }
};
assert.equal(tryMint(mine), "ok", `${deploy.cluster} USDC should be accepted`);
assert.equal(tryMint(theirs), "refused", "the other cluster's USDC should be refused");
assert.equal(tryMint(Keypair.generate().publicKey), "refused", "a random token should be refused");
console.log(`  ✓ accepts ${deploy.cluster} USDC and wrapped SOL; refuses the other cluster's USDC and other tokens`);
