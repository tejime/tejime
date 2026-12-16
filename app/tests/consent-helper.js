// Test helper: a create_deal plus the seller's and arbitrator's signed
// consents, signed with their test keypairs, as a real funding transaction carries them.
import { ed25519 } from "@noble/curves/ed25519";
import * as E from "../web/escrow-client.js";

export function consentedCreate(programId, p, sellerKp, arbKp, { sellerRole = "seller", arbRole = "arbitrator", override = {} } = {}) {
  p = { consentExpires: Math.floor(Date.now() / 1000) + 3600, ...p };
  const { ix, deal } = E.createDealIx(programId, p);
  const terms = { program: programId, deal, buyer: p.buyer, seller: p.seller, arbitrator: p.arbitrator, mint: p.mint,
    amount: p.amount, deliveryPeriod: p.deliveryPeriod, reviewPeriod: p.reviewPeriod, arbitrationWindow: p.arbitrationWindow,
    arbitratorFeeBps: p.arbitratorFeeBps, fallbackBuyerBps: p.fallbackBuyerBps, termsHash: p.termsHash,
    consentExpires: p.consentExpires, ...override };
  const digest = E.consentDigest(terms);
  const sign = (kp, role) => ed25519.sign(new TextEncoder().encode(E.consentMessage(role, digest, p.consentExpires)), kp.secretKey.slice(0, 32));
  const consent = E.consentIxs(digest, p.consentExpires, {
    seller: p.seller, sellerSig: sign(sellerKp, sellerRole), arbitrator: p.arbitrator, arbitratorSig: sign(arbKp, arbRole) });
  return { deal, ix, consent, ixs: [...consent, ix] };
}
