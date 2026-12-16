//! Deal settlement program for SPL tokens (USDC, wrapped SOL, etc.).
//!
//! Open-source software. No admin, no config account, no pause switch,
//! no fee setter. Anyone can call it directly; no frontend is required.
//!
//! Flow:
//!   create_deal            buyer funds the vault. The seller and the
//!                          arbitrator must each have signed a consent to
//!                          these exact terms (see "Consent" below); the
//!                          program checks both signatures before funding
//!   mark_delivered         seller -> starts the buyer's review window; may
//!                          record a fingerprint (hash) of the delivery proof
//!   release                buyer  -> seller paid
//!   claim_after_review     seller -> paid if buyer stayed silent
//!   refund_after_deadline  buyer  -> full refund if never delivered
//!   cancel_by_seller       seller -> full refund, before any dispute
//!   propose_split / accept_split / revoke_split
//!                          buyer + seller agree on any split, any time; a
//!                          proposal lasts 7 days and is cleared when the deal
//!                          moves to Delivered or Disputed
//!   open_dispute           buyer or seller, during the review window; may
//!                          record a fingerprint (hash) of their evidence
//!   amend_deal             buyer + seller jointly extend the running deadline
//!                          and/or replace the arbitrator (the new arbitrator
//!                          must consent too); signed like the deal consent
//!   resolve_dispute        the arbitrator chosen by the parties splits the
//!                          funds, only inside the arbitration window
//!   fallback_settle        arbitrator never acted -> agreed fallback split
//!
//! claim_after_review, refund_after_deadline and fallback_settle can be
//! triggered by anyone once their time has come: where the money goes is
//! fixed, so a party who has lost their keys can't lock the funds.
//!
//! The only revenue is a fixed software fee, taken in the same transaction at
//! settlement and sent straight to FEE_WALLET. It is charged only on what the
//! seller receives. Refunds and cancellations never pay a fee. The
//! arbitrator's fee comes off the top of a ruling, whatever the split, and
//! goes 100% to the arbitrator.

use anchor_lang::prelude::*;
use anchor_lang::solana_program::{ed25519_program, hash::hashv, sysvar::instructions as ix_sysvar};
use anchor_spl::token_interface::{
    self, CloseAccount, Mint, TokenAccount, TokenInterface, TransferChecked,
};

declare_id!("91hFvY7h9Q9sv56p5aKDaC4gJMjWg4FhmsgUU9Kb3ouv");

/// Software fee wallet and rate, fixed in code. Changing them means
/// deploying a new program version that users opt into.
/// Fee wallet. Set by scripts/release.mjs from deploy.json; never edit by hand.
pub const FEE_WALLET: Pubkey = pubkey!("CgR66wXmige1qWmZkHBEdpiiLxg7A58X7WrYQCTbUzgT");
pub const FEE_BPS: u16 = 75; // 0.75%

/// Only these mints can be escrowed: tokens without freeze/delegate tricks
/// controlled by a deal party. USDC (Circle) and wrapped SOL.
#[cfg(feature = "mainnet")]
pub const USDC_MINT: Pubkey = pubkey!("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
#[cfg(not(feature = "mainnet"))]
pub const USDC_MINT: Pubkey = pubkey!("4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU");
pub const WSOL_MINT: Pubkey = pubkey!("So11111111111111111111111111111111111111112");

#[cfg(all(feature = "mainnet", feature = "localnet"))]
compile_error!("`mainnet` and `localnet` can't be combined: localnet accepts any token.");

/// `localnet` builds (local test validator only) accept any classic SPL mint.
pub fn is_allowed_mint(mint: &Pubkey) -> bool {
    cfg!(feature = "localnet") || *mint == USDC_MINT || *mint == WSOL_MINT
}

pub const MAX_ARBITRATOR_FEE_BPS: u16 = 1_000; // 10%
pub const MIN_REVIEW_PERIOD: i64 = 60 * 60; // 1 hour
pub const MAX_REVIEW_PERIOD: i64 = 30 * 86_400; // 30 days
pub const MIN_ARBITRATION_WINDOW: i64 = 86_400; // 1 day
pub const MAX_ARBITRATION_WINDOW: i64 = 90 * 86_400; // 90 days
pub const MIN_DELIVERY_PERIOD: i64 = 60 * 60; // 1 hour
pub const MAX_DELIVERY_PERIOD: i64 = 180 * 86_400; // 180 days
pub const PROPOSAL_TTL: i64 = 7 * 86_400; // a split proposal lasts 7 days
pub const MAX_EXTENSION: i64 = 180 * 86_400; // longest extension per amendment
const BPS: u128 = 10_000;

#[program]
pub mod escrow {
    use super::*;

    #[allow(clippy::too_many_arguments)]
    pub fn create_deal(
        ctx: Context<CreateDeal>,
        deal_id: u64,
        amount: u64,
        delivery_period: i64,
        review_period: i64,
        arbitration_window: i64,
        arbitrator_fee_bps: u16,
        fallback_buyer_bps: u16,
        terms_hash: [u8; 32],
        consent_expires: i64,
    ) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let buyer = ctx.accounts.buyer.key();
        let seller = ctx.accounts.seller.key();
        let arbitrator = ctx.accounts.arbitrator.key();
        require!(amount > 0, EscrowError::ZeroAmount);
        require!(is_allowed_mint(&ctx.accounts.mint.key()), EscrowError::MintNotAllowed);
        require_keys_eq!(ctx.accounts.token_program.key(), anchor_spl::token::ID, EscrowError::MintNotAllowed);
        require_keys_neq!(buyer, seller, EscrowError::SameParty);
        require!(
            arbitrator != buyer && arbitrator != seller && arbitrator != Pubkey::default(),
            EscrowError::BadArbitrator
        );
        require!(
            (MIN_DELIVERY_PERIOD..=MAX_DELIVERY_PERIOD).contains(&delivery_period),
            EscrowError::BadDeadline
        );
        let delivery_deadline = now + delivery_period;
        require!(
            (MIN_REVIEW_PERIOD..=MAX_REVIEW_PERIOD).contains(&review_period),
            EscrowError::BadReviewPeriod
        );
        require!(
            (MIN_ARBITRATION_WINDOW..=MAX_ARBITRATION_WINDOW).contains(&arbitration_window),
            EscrowError::BadArbitrationWindow
        );
        require!(arbitrator_fee_bps <= MAX_ARBITRATOR_FEE_BPS, EscrowError::FeeTooHigh);
        require!(fallback_buyer_bps as u128 <= BPS, EscrowError::BadSplit);

        // Consent: the seller and the arbitrator must each have signed these
        // exact terms, for this exact deal, before the consent expired.
        require!(now <= consent_expires, EscrowError::ConsentExpired);
        let digest = consent_digest(&ConsentTerms {
            program: crate::ID,
            deal: ctx.accounts.deal.key(),
            buyer,
            seller,
            arbitrator,
            mint: ctx.accounts.mint.key(),
            amount,
            delivery_period,
            review_period,
            arbitration_window,
            arbitrator_fee_bps,
            fallback_buyer_bps,
            terms_hash,
            consent_expires,
        });
        verify_consents(
            &ctx.accounts.instructions,
            &[
                (seller, consent_message("seller", &digest, consent_expires)),
                (arbitrator, consent_message("arbitrator", &digest, consent_expires)),
            ],
        )?;

        let cpi = CpiContext::new(
            ctx.accounts.token_program.to_account_info(),
            TransferChecked {
                from: ctx.accounts.buyer_token.to_account_info(),
                mint: ctx.accounts.mint.to_account_info(),
                to: ctx.accounts.vault.to_account_info(),
                authority: ctx.accounts.buyer.to_account_info(),
            },
        );
        token_interface::transfer_checked(cpi, amount, ctx.accounts.mint.decimals)?;
        ctx.accounts.vault.reload()?;
        require!(
            ctx.accounts.vault.amount == amount,
            EscrowError::TransferFeeTokenNotSupported
        );

        let d = &mut ctx.accounts.deal;
        d.deal_id = deal_id;
        d.buyer = buyer;
        d.seller = seller;
        d.arbitrator = arbitrator;
        d.mint = ctx.accounts.mint.key();
        d.amount = amount;
        d.arbitrator_fee_bps = arbitrator_fee_bps;
        d.fallback_buyer_bps = fallback_buyer_bps;
        d.created_at = now;
        d.delivery_deadline = delivery_deadline;
        d.review_period = review_period;
        d.review_deadline = 0;
        d.arbitration_window = arbitration_window;
        d.dispute_opened_at = 0;
        d.terms_hash = terms_hash;
        d.state = DealState::Funded;
        d.proposed_by = Pubkey::default();
        d.proposed_buyer_bps = 0;
        d.proposed_at = 0;
        d.bump = ctx.bumps.deal;
        d.vault_bump = ctx.bumps.vault;
        d.delivery_evidence = [0; 32];
        d.dispute_evidence = [0; 32];
        d.amend_count = 0;

        emit!(DealCreated {
            deal: d.key(),
            buyer,
            seller,
            arbitrator,
            mint: d.mint,
            amount,
            arbitrator_fee_bps,
            fallback_buyer_bps,
            delivery_deadline,
            terms_hash,
        });
        Ok(())
    }

    /// `evidence_hash`: optional fingerprint of the delivery proof (all zeros
    /// for none). Only the hash goes on-chain; the proof itself stays private.
    pub fn mark_delivered(ctx: Context<SellerAction>, evidence_hash: [u8; 32]) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let d = &mut ctx.accounts.deal;
        require!(d.state == DealState::Funded, EscrowError::WrongState);
        require!(now <= d.delivery_deadline, EscrowError::DeadlinePassed);
        d.state = DealState::Delivered;
        d.review_deadline = now.checked_add(d.review_period).ok_or(EscrowError::MathOverflow)?;
        d.delivery_evidence = evidence_hash;
        clear_proposal(d);
        emit!(DealDelivered { deal: d.key(), review_deadline: d.review_deadline, evidence_hash });
        Ok(())
    }

    /// Only after delivery, during the review window. Before delivery the
    /// buyer is covered by refund_after_deadline and the seller by cancel.
    /// `evidence_hash`: optional fingerprint of the opener's evidence.
    pub fn open_dispute(ctx: Context<PartyAction>, evidence_hash: [u8; 32]) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let caller = ctx.accounts.caller.key();
        let d = &mut ctx.accounts.deal;
        require!(caller == d.buyer || caller == d.seller, EscrowError::Unauthorized);
        require!(d.state == DealState::Delivered, EscrowError::WrongState);
        require!(now <= d.review_deadline, EscrowError::ReviewWindowClosed);
        d.state = DealState::Disputed;
        d.dispute_opened_at = now;
        d.dispute_evidence = evidence_hash;
        clear_proposal(d);
        emit!(DisputeOpened {
            deal: d.key(),
            opener: caller,
            fallback_at: now + d.arbitration_window,
            evidence_hash,
        });
        Ok(())
    }

    /// Buyer or seller proposes a split. The other side settles it with
    /// accept_split. Works in every state, including during a dispute. A
    /// proposal lasts PROPOSAL_TTL and is cleared when the deal changes state.
    pub fn propose_split(ctx: Context<PartyAction>, buyer_bps: u16) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let caller = ctx.accounts.caller.key();
        let d = &mut ctx.accounts.deal;
        require!(caller == d.buyer || caller == d.seller, EscrowError::Unauthorized);
        require!(buyer_bps as u128 <= BPS, EscrowError::BadSplit);
        d.proposed_by = caller;
        d.proposed_buyer_bps = buyer_bps;
        d.proposed_at = now;
        emit!(SplitProposed { deal: d.key(), proposed_by: caller, buyer_bps, expires_at: now + PROPOSAL_TTL });
        Ok(())
    }

    /// The proposer withdraws their open proposal.
    pub fn revoke_split(ctx: Context<PartyAction>) -> Result<()> {
        let caller = ctx.accounts.caller.key();
        let d = &mut ctx.accounts.deal;
        require!(d.proposed_by != Pubkey::default() && d.proposed_by == caller, EscrowError::NoProposal);
        clear_proposal(d);
        emit!(SplitRevoked { deal: d.key(), by: caller });
        Ok(())
    }

    pub fn release(ctx: Context<Settle>) -> Result<()> {
        let d = &ctx.accounts.deal;
        require_keys_eq!(ctx.accounts.caller.key(), d.buyer, EscrowError::Unauthorized);
        require!(
            d.state == DealState::Funded || d.state == DealState::Delivered,
            EscrowError::WrongState
        );
        let (b, s, f) = simple_split(d.amount, 0)?;
        settle(&ctx.accounts, SettleKind::Released, b, s, f)
    }

    /// Anyone may trigger this once the review window has closed; the money
    /// can only go to the seller (and the fixed software fee).
    pub fn claim_after_review(ctx: Context<Settle>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let d = &ctx.accounts.deal;
        require!(d.state == DealState::Delivered, EscrowError::WrongState);
        require!(now > d.review_deadline, EscrowError::ReviewWindowOpen);
        let (b, s, f) = simple_split(d.amount, 0)?;
        settle(&ctx.accounts, SettleKind::Released, b, s, f)
    }

    /// Anyone may trigger this once the delivery deadline has passed
    /// undelivered; the money can only go back to the buyer.
    pub fn refund_after_deadline(ctx: Context<Settle>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let d = &ctx.accounts.deal;
        require!(d.state == DealState::Funded, EscrowError::WrongState);
        require!(now > d.delivery_deadline, EscrowError::DeadlineNotPassed);
        settle(&ctx.accounts, SettleKind::Refunded, d.amount, 0, 0)
    }

    /// Seller refunds in full. Not during a dispute: once a dispute is open
    /// it ends by agreement, by the arbitrator, or by the fallback.
    pub fn cancel_by_seller(ctx: Context<Settle>) -> Result<()> {
        let d = &ctx.accounts.deal;
        require_keys_eq!(ctx.accounts.caller.key(), d.seller, EscrowError::Unauthorized);
        require!(
            d.state == DealState::Funded || d.state == DealState::Delivered,
            EscrowError::WrongState
        );
        settle(&ctx.accounts, SettleKind::Refunded, d.amount, 0, 0)
    }

    /// `buyer_bps` must match the stored proposal, so a last-second change
    /// by the proposer can't trick the acceptor.
    pub fn accept_split(ctx: Context<Settle>, buyer_bps: u16) -> Result<()> {
        let caller = ctx.accounts.caller.key();
        let d = &ctx.accounts.deal;
        require!(caller == d.buyer || caller == d.seller, EscrowError::Unauthorized);
        require!(
            d.proposed_by != Pubkey::default() && d.proposed_by != caller,
            EscrowError::NoProposal
        );
        require!(d.proposed_buyer_bps == buyer_bps, EscrowError::ProposalChanged);
        let now = Clock::get()?.unix_timestamp;
        require!(now <= d.proposed_at.saturating_add(PROPOSAL_TTL), EscrowError::ProposalExpired);
        let (b, s, f) = simple_split(d.amount, buyer_bps)?;
        settle(&ctx.accounts, SettleKind::Mutual, b, s, f)
    }

    /// Only the arbitrator the parties chose, and only inside the agreed
    /// arbitration window. After it, only fallback_settle applies. The
    /// arbitrator's fee comes off the top, whatever the split.
    pub fn resolve_dispute(ctx: Context<Resolve>, buyer_bps: u16) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let d = &ctx.accounts.settle.deal;
        require_keys_eq!(ctx.accounts.arbitrator.key(), d.arbitrator, EscrowError::Unauthorized);
        require!(d.state == DealState::Disputed, EscrowError::WrongState);
        require!(now <= arbitration_deadline(d), EscrowError::ArbitrationWindowClosed);
        let (b, s, arb, f) = dispute_split(d.amount, buyer_bps, d.arbitrator_fee_bps)?;
        let a = &ctx.accounts;
        let signer_seeds = deal_seeds(&a.settle.deal);
        let id = signer_seeds.1;
        let bump = [signer_seeds.2];
        let seeds: &[&[u8]] = &[b"deal", signer_seeds.0.as_ref(), id.as_ref(), &bump];
        pay(&a.settle, &a.arbitrator_token, arb, &[seeds])?;
        settle(&a.settle, SettleKind::Arbitrated, b, s, f)?;
        emit!(ArbitratorPaid { deal: a.settle.deal.key(), amount: arb });
        Ok(())
    }

    /// Buyer and seller jointly change an open deal: push the running deadline
    /// back by `extend_by` seconds and/or replace the arbitrator. The caller
    /// is one party; the other party (and a new arbitrator) must have signed
    /// the amendment, carried as Ed25519 instructions like the deal consent.
    ///
    /// The running deadline is the delivery deadline (Funded), the review
    /// deadline (Delivered) or the arbitrator's deadline (Disputed). It is
    /// extended from now if it has already passed. A consent covers the
    /// deal's current state and amendment count, so it can be used only once.
    pub fn amend_deal(
        ctx: Context<Amend>,
        new_arbitrator: Pubkey,
        extend_by: i64,
        consent_expires: i64,
    ) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let caller = ctx.accounts.caller.key();
        let deal_key = ctx.accounts.deal.key();
        let d = &mut ctx.accounts.deal;
        require!(caller == d.buyer || caller == d.seller, EscrowError::Unauthorized);
        require!((0..=MAX_EXTENSION).contains(&extend_by), EscrowError::BadExtension);
        let swap = new_arbitrator != d.arbitrator;
        require!(swap || extend_by > 0, EscrowError::NothingToAmend);
        if swap {
            require!(
                new_arbitrator != d.buyer && new_arbitrator != d.seller && new_arbitrator != Pubkey::default(),
                EscrowError::BadArbitrator
            );
        }
        require!(now <= consent_expires, EscrowError::ConsentExpired);

        let digest = amend_digest(&AmendTerms {
            program: crate::ID,
            deal: deal_key,
            amend_count: d.amend_count,
            state: d.state as u8,
            new_arbitrator,
            extend_by,
            consent_expires,
        });
        let (other, other_role) = if caller == d.buyer { (d.seller, "seller") } else { (d.buyer, "buyer") };
        let mut expected = vec![(other, amend_message(other_role, &digest, consent_expires))];
        if swap {
            expected.push((new_arbitrator, amend_message("arbitrator", &digest, consent_expires)));
        }
        verify_consents(&ctx.accounts.instructions, &expected)?;

        let new_deadline = match d.state {
            DealState::Funded => {
                d.delivery_deadline = extend(d.delivery_deadline, now, extend_by)?;
                d.delivery_deadline
            }
            DealState::Delivered => {
                d.review_deadline = extend(d.review_deadline, now, extend_by)?;
                d.review_deadline
            }
            DealState::Disputed => {
                // The arbitrator's deadline is dispute_opened_at + window, so
                // move the start of the window.
                let to = extend(arbitration_deadline(d), now, extend_by)?;
                d.dispute_opened_at = to.checked_sub(d.arbitration_window).ok_or(EscrowError::MathOverflow)?;
                to
            }
        };
        d.arbitrator = new_arbitrator;
        d.amend_count = d.amend_count.checked_add(1).ok_or(EscrowError::MathOverflow)?;
        emit!(DealAmended {
            deal: deal_key,
            amend_count: d.amend_count,
            state: d.state as u8,
            arbitrator: new_arbitrator,
            extend_by,
            new_deadline,
        });
        Ok(())
    }

    /// The arbitrator never acted within the agreed window: anyone can
    /// trigger the fallback split agreed at creation. No arbitrator fee.
    pub fn fallback_settle(ctx: Context<Settle>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let d = &ctx.accounts.deal;
        require!(d.state == DealState::Disputed, EscrowError::WrongState);
        require!(now > arbitration_deadline(d), EscrowError::ArbitrationWindowOpen);
        let (b, s, f) = simple_split(d.amount, d.fallback_buyer_bps)?;
        settle(&ctx.accounts, SettleKind::Fallback, b, s, f)
    }
}

// ---------------------------------------------------------------- consent
//
// The seller and the arbitrator each sign, with their wallet, a short text
// message naming their role and a digest of every deal term. The buyer's
// funding transaction carries both signatures in an instruction to Solana's
// Ed25519 signature program, placed before create_deal. That program rejects
// the whole transaction if a signature is invalid; create_deal then checks
// that signatures by exactly the seller's and arbitrator's keys, over exactly
// the messages it rebuilds from its own arguments, are present.

pub const CONSENT_DOMAIN: &[u8] = b"tejime-consent-v1";

/// Everything a consent covers. The deal address binds the buyer and deal id.
pub struct ConsentTerms {
    pub program: Pubkey,
    pub deal: Pubkey,
    pub buyer: Pubkey,
    pub seller: Pubkey,
    pub arbitrator: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
    pub delivery_period: i64,
    pub review_period: i64,
    pub arbitration_window: i64,
    pub arbitrator_fee_bps: u16,
    pub fallback_buyer_bps: u16,
    pub terms_hash: [u8; 32],
    pub consent_expires: i64,
}

pub fn consent_digest(t: &ConsentTerms) -> [u8; 32] {
    hashv(&[
        CONSENT_DOMAIN,
        t.program.as_ref(),
        t.deal.as_ref(),
        t.buyer.as_ref(),
        t.seller.as_ref(),
        t.arbitrator.as_ref(),
        t.mint.as_ref(),
        &t.amount.to_le_bytes(),
        &t.delivery_period.to_le_bytes(),
        &t.review_period.to_le_bytes(),
        &t.arbitration_window.to_le_bytes(),
        &t.arbitrator_fee_bps.to_le_bytes(),
        &t.fallback_buyer_bps.to_le_bytes(),
        &t.terms_hash,
        &t.consent_expires.to_le_bytes(),
    ])
    .to_bytes()
}

fn to_hex(digest: &[u8; 32]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut hex = String::with_capacity(64);
    for b in digest {
        hex.push(HEX[(b >> 4) as usize] as char);
        hex.push(HEX[(b & 15) as usize] as char);
    }
    hex
}

/// The exact text a party signs. Kept short so both fit in one transaction.
pub fn consent_message(role: &str, digest: &[u8; 32], expires: i64) -> Vec<u8> {
    let hex = to_hex(digest);
    format!("Tejime deal consent v1\nRole: {role}\nDeal digest: {hex}\nValid until (unix): {expires}").into_bytes()
}

pub const AMEND_DOMAIN: &[u8] = b"tejime-amend-v1";

/// Everything an amendment consent covers. `amend_count` and `state` make a
/// signed amendment usable once, and only in the state it was signed for.
pub struct AmendTerms {
    pub program: Pubkey,
    pub deal: Pubkey,
    pub amend_count: u16,
    pub state: u8,
    pub new_arbitrator: Pubkey,
    pub extend_by: i64,
    pub consent_expires: i64,
}

pub fn amend_digest(t: &AmendTerms) -> [u8; 32] {
    hashv(&[
        AMEND_DOMAIN,
        t.program.as_ref(),
        t.deal.as_ref(),
        &t.amend_count.to_le_bytes(),
        &[t.state],
        t.new_arbitrator.as_ref(),
        &t.extend_by.to_le_bytes(),
        &t.consent_expires.to_le_bytes(),
    ])
    .to_bytes()
}

/// The exact text a party signs to agree to an amendment.
pub fn amend_message(role: &str, digest: &[u8; 32], expires: i64) -> Vec<u8> {
    let hex = to_hex(digest);
    format!("Tejime deal amendment v1\nRole: {role}\nAmendment digest: {hex}\nValid until (unix): {expires}").into_bytes()
}

/// Require, for each (key, message), an Ed25519 program instruction earlier in
/// this transaction that verified a signature by `key` over exactly `message`.
/// Only offsets pointing inside that same instruction (u16::MAX) are accepted,
/// so its data can't borrow a key or message from elsewhere in the transaction.
fn verify_consents(instructions: &AccountInfo, expected: &[(Pubkey, Vec<u8>)]) -> Result<()> {
    let current = ix_sysvar::load_current_index_checked(instructions)? as usize;
    let mut found = vec![false; expected.len()];
    for i in 0..current {
        let ix = ix_sysvar::load_instruction_at_checked(i, instructions)?;
        if ix.program_id != ed25519_program::ID {
            continue;
        }
        let d = &ix.data;
        if d.len() < 2 {
            continue;
        }
        let count = d[0] as usize;
        for k in 0..count {
            let o = 2 + k * 14;
            if d.len() < o + 14 {
                break;
            }
            let at = |p: usize| u16::from_le_bytes([d[o + p], d[o + p + 1]]);
            let (sig_ix, pk_off, pk_ix) = (at(2), at(4) as usize, at(6));
            let (msg_off, msg_len, msg_ix) = (at(8) as usize, at(10) as usize, at(12));
            if sig_ix != u16::MAX || pk_ix != u16::MAX || msg_ix != u16::MAX {
                continue;
            }
            if d.len() < pk_off + 32 || d.len() < msg_off + msg_len {
                continue;
            }
            let (pk, msg) = (&d[pk_off..pk_off + 32], &d[msg_off..msg_off + msg_len]);
            for (j, (want_pk, want_msg)) in expected.iter().enumerate() {
                if pk == want_pk.as_ref() && msg == want_msg.as_slice() {
                    found[j] = true;
                }
            }
        }
    }
    require!(found.iter().all(|f| *f), EscrowError::ConsentMissing);
    Ok(())
}

// ---------------------------------------------------------------- helpers

/// Last second the arbitrator may rule. fallback_settle opens one second later.
fn arbitration_deadline(d: &Deal) -> i64 {
    d.dispute_opened_at.saturating_add(d.arbitration_window)
}

/// A deadline pushed back by `by` seconds, counted from now if it has passed.
fn extend(deadline: i64, now: i64, by: i64) -> Result<i64> {
    Ok(deadline.max(now).checked_add(by).ok_or(EscrowError::MathOverflow)?)
}

fn clear_proposal(d: &mut Deal) {
    d.proposed_by = Pubkey::default();
    d.proposed_buyer_bps = 0;
    d.proposed_at = 0;
}

// ---------------------------------------------------------------- math

fn bps_of(amount: u64, bps: u16) -> Result<u64> {
    let v = (amount as u128)
        .checked_mul(bps as u128)
        .ok_or(EscrowError::MathOverflow)?
        / BPS;
    Ok(v as u64)
}

/// (to_buyer, to_seller, software_fee). Software fee only on the seller's part.
pub fn simple_split(amount: u64, buyer_bps: u16) -> Result<(u64, u64, u64)> {
    require!(buyer_bps as u128 <= BPS, EscrowError::BadSplit);
    let buyer = bps_of(amount, buyer_bps)?;
    let seller_gross = amount - buyer;
    let fee = bps_of(seller_gross, FEE_BPS)?;
    Ok((buyer, seller_gross - fee, fee))
}

/// (to_buyer, to_seller, to_arbitrator, software_fee). Always sums to amount.
/// The arbitrator's fee comes off the top, so it is the same for every
/// ruling; the rest is split as the arbitrator decides. The software fee is
/// charged only on the seller's part.
pub fn dispute_split(amount: u64, buyer_bps: u16, arb_fee_bps: u16) -> Result<(u64, u64, u64, u64)> {
    require!(buyer_bps as u128 <= BPS, EscrowError::BadSplit);
    require!(arb_fee_bps <= MAX_ARBITRATOR_FEE_BPS, EscrowError::FeeTooHigh);
    let arb = bps_of(amount, arb_fee_bps)?;
    let rest = amount - arb;
    let (buyer, seller, sw) = simple_split(rest, buyer_bps)?;
    Ok((buyer, seller, arb, sw))
}

// ------------------------------------------------------------- transfers

fn deal_seeds(d: &Deal) -> (Pubkey, [u8; 8], u8) {
    (d.buyer, d.deal_id.to_le_bytes(), d.bump)
}

fn pay<'info>(
    a: &Settle<'info>,
    to: &InterfaceAccount<'info, TokenAccount>,
    amount: u64,
    signer: &[&[&[u8]]],
) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    let cpi = CpiContext::new_with_signer(
        a.token_program.to_account_info(),
        TransferChecked {
            from: a.vault.to_account_info(),
            mint: a.mint.to_account_info(),
            to: to.to_account_info(),
            authority: a.deal.to_account_info(),
        },
        signer,
    );
    token_interface::transfer_checked(cpi, amount, a.mint.decimals)
}

/// Pays buyer, seller and the software fee, returns any stray extra tokens
/// to the buyer, and closes the vault. The deal account is closed by the
/// `close = buyer` constraint.
fn settle(a: &Settle, kind: SettleKind, to_buyer: u64, to_seller: u64, fee: u64) -> Result<()> {
    let d = &a.deal;
    let arb_paid = if kind == SettleKind::Arbitrated {
        d.amount - to_buyer - to_seller - fee
    } else {
        0
    };
    require!(
        to_buyer as u128 + to_seller as u128 + fee as u128 + arb_paid as u128 == d.amount as u128,
        EscrowError::MathOverflow
    );
    require!(a.vault.amount >= d.amount, EscrowError::VaultShort);
    let extra = a.vault.amount - d.amount;

    let (buyer_key, id, bump) = deal_seeds(d);
    let bump = [bump];
    let seeds: &[&[u8]] = &[b"deal", buyer_key.as_ref(), id.as_ref(), &bump];
    let signer = &[seeds];

    pay(a, &a.buyer_token, to_buyer + extra, signer)?;
    pay(a, &a.seller_token, to_seller, signer)?;
    pay(a, &a.fee_token, fee, signer)?;

    token_interface::close_account(CpiContext::new_with_signer(
        a.token_program.to_account_info(),
        CloseAccount {
            account: a.vault.to_account_info(),
            destination: a.buyer.to_account_info(),
            authority: a.deal.to_account_info(),
        },
        signer,
    ))?;

    emit!(DealSettled {
        deal: d.key(),
        kind: kind as u8,
        to_buyer,
        to_seller,
        to_arbitrator: arb_paid,
        software_fee: fee,
    });
    Ok(())
}

// --------------------------------------------------------------- accounts

#[derive(Accounts)]
#[instruction(deal_id: u64)]
pub struct CreateDeal<'info> {
    #[account(mut)]
    pub buyer: Signer<'info>,
    /// CHECK: stored as a pubkey only.
    pub seller: UncheckedAccount<'info>,
    /// CHECK: stored as a pubkey only; chosen by the parties.
    pub arbitrator: UncheckedAccount<'info>,
    #[account(mint::token_program = token_program)]
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(
        init,
        payer = buyer,
        space = 8 + Deal::INIT_SPACE,
        seeds = [b"deal", buyer.key().as_ref(), &deal_id.to_le_bytes()],
        bump
    )]
    pub deal: Account<'info, Deal>,
    #[account(
        init,
        payer = buyer,
        seeds = [b"vault", deal.key().as_ref()],
        bump,
        token::mint = mint,
        token::authority = deal,
        token::token_program = token_program
    )]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    #[account(mut, token::mint = mint, token::authority = buyer, token::token_program = token_program)]
    pub buyer_token: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
    pub system_program: Program<'info, System>,
    /// CHECK: the instructions sysvar, read to find the consent signatures.
    #[account(address = ix_sysvar::ID)]
    pub instructions: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct SellerAction<'info> {
    pub seller: Signer<'info>,
    #[account(mut, has_one = seller @ EscrowError::Unauthorized)]
    pub deal: Account<'info, Deal>,
}

#[derive(Accounts)]
pub struct Amend<'info> {
    pub caller: Signer<'info>,
    #[account(
        mut,
        seeds = [b"deal", deal.buyer.as_ref(), &deal.deal_id.to_le_bytes()],
        bump = deal.bump
    )]
    pub deal: Account<'info, Deal>,
    /// CHECK: the instructions sysvar, read to find the amendment signatures.
    #[account(address = ix_sysvar::ID)]
    pub instructions: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct PartyAction<'info> {
    pub caller: Signer<'info>,
    #[account(mut)]
    pub deal: Account<'info, Deal>,
}

/// Every instruction that ends a deal. Who may call is checked in each
/// handler; where money may go is fixed here.
#[derive(Accounts)]
pub struct Settle<'info> {
    pub caller: Signer<'info>,
    #[account(
        mut,
        close = buyer,
        has_one = buyer,
        has_one = seller,
        has_one = mint,
        seeds = [b"deal", buyer.key().as_ref(), &deal.deal_id.to_le_bytes()],
        bump = deal.bump
    )]
    pub deal: Account<'info, Deal>,
    #[account(mut, seeds = [b"vault", deal.key().as_ref()], bump = deal.vault_bump)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    #[account(mint::token_program = token_program)]
    pub mint: InterfaceAccount<'info, Mint>,
    /// CHECK: verified by `has_one = buyer`; receives rent back.
    #[account(mut)]
    pub buyer: UncheckedAccount<'info>,
    /// CHECK: verified by `has_one = seller`.
    pub seller: UncheckedAccount<'info>,
    #[account(mut, token::mint = mint, token::authority = buyer, token::token_program = token_program)]
    pub buyer_token: InterfaceAccount<'info, TokenAccount>,
    #[account(mut, token::mint = mint, token::authority = seller, token::token_program = token_program)]
    pub seller_token: InterfaceAccount<'info, TokenAccount>,
    #[account(
        mut,
        token::mint = mint,
        token::authority = FEE_WALLET,
        token::token_program = token_program
    )]
    pub fee_token: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
}

#[derive(Accounts)]
pub struct Resolve<'info> {
    pub arbitrator: Signer<'info>,
    pub settle: Settle<'info>,
    #[account(
        mut,
        token::mint = settle.mint,
        token::authority = arbitrator,
        token::token_program = settle.token_program
    )]
    pub arbitrator_token: InterfaceAccount<'info, TokenAccount>,
}

// ------------------------------------------------------------------ state

#[account]
#[derive(InitSpace)]
pub struct Deal {
    pub deal_id: u64,
    pub buyer: Pubkey,
    pub seller: Pubkey,
    pub arbitrator: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
    pub arbitrator_fee_bps: u16,
    pub fallback_buyer_bps: u16,
    pub created_at: i64,
    pub delivery_deadline: i64,
    pub review_period: i64,
    pub review_deadline: i64,
    pub arbitration_window: i64,
    pub dispute_opened_at: i64,
    pub terms_hash: [u8; 32],
    pub state: DealState,
    pub proposed_by: Pubkey,
    pub proposed_buyer_bps: u16,
    pub proposed_at: i64,
    pub bump: u8,
    pub vault_bump: u8,
    /// Fingerprint of the seller's delivery proof (zeros if none).
    pub delivery_evidence: [u8; 32],
    /// Fingerprint of the dispute opener's evidence (zeros if none).
    pub dispute_evidence: [u8; 32],
    /// Number of amendments so far; part of every amendment consent.
    pub amend_count: u16,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace)]
pub enum DealState {
    Funded,
    Delivered,
    Disputed,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum SettleKind {
    Released = 0,
    Refunded = 1,
    Mutual = 2,
    Arbitrated = 3,
    Fallback = 4,
}

// ----------------------------------------------------------------- events

#[event]
pub struct DealCreated {
    pub deal: Pubkey,
    pub buyer: Pubkey,
    pub seller: Pubkey,
    pub arbitrator: Pubkey,
    pub mint: Pubkey,
    pub amount: u64,
    pub arbitrator_fee_bps: u16,
    pub fallback_buyer_bps: u16,
    pub delivery_deadline: i64,
    pub terms_hash: [u8; 32],
}

#[event]
pub struct DealDelivered {
    pub deal: Pubkey,
    pub review_deadline: i64,
    pub evidence_hash: [u8; 32],
}

#[event]
pub struct DisputeOpened {
    pub deal: Pubkey,
    pub opener: Pubkey,
    pub fallback_at: i64,
    pub evidence_hash: [u8; 32],
}

#[event]
pub struct DealAmended {
    pub deal: Pubkey,
    pub amend_count: u16,
    /// 0 funded (delivery deadline), 1 delivered (review), 2 disputed (arbitrator)
    pub state: u8,
    pub arbitrator: Pubkey,
    pub extend_by: i64,
    pub new_deadline: i64,
}

#[event]
pub struct SplitProposed {
    pub deal: Pubkey,
    pub proposed_by: Pubkey,
    pub buyer_bps: u16,
    pub expires_at: i64,
}

#[event]
pub struct SplitRevoked {
    pub deal: Pubkey,
    pub by: Pubkey,
}

#[event]
pub struct ArbitratorPaid {
    pub deal: Pubkey,
    pub amount: u64,
}

#[event]
pub struct DealSettled {
    pub deal: Pubkey,
    /// 0 released, 1 refunded, 2 mutual split, 3 arbitrated, 4 fallback
    pub kind: u8,
    pub to_buyer: u64,
    pub to_seller: u64,
    pub to_arbitrator: u64,
    pub software_fee: u64,
}

// ----------------------------------------------------------------- errors

#[error_code]
pub enum EscrowError {
    #[msg("Arbitrator fee is above 10%")]
    FeeTooHigh,
    #[msg("Amount must be greater than zero")]
    ZeroAmount,
    #[msg("Buyer and seller must be different wallets")]
    SameParty,
    #[msg("Arbitrator must be a third wallet, not the buyer or seller")]
    BadArbitrator,
    #[msg("Delivery period must be between 1 hour and 180 days")]
    BadDeadline,
    #[msg("Review period must be between 1 hour and 30 days")]
    BadReviewPeriod,
    #[msg("Arbitration window must be between 1 and 90 days")]
    BadArbitrationWindow,
    #[msg("Tokens with transfer fees are not supported")]
    TransferFeeTokenNotSupported,
    #[msg("Not allowed for this wallet")]
    Unauthorized,
    #[msg("Deal is not in the right state for this action")]
    WrongState,
    #[msg("Delivery deadline has passed")]
    DeadlinePassed,
    #[msg("Delivery deadline has not passed yet")]
    DeadlineNotPassed,
    #[msg("Review window is closed")]
    ReviewWindowClosed,
    #[msg("Review window is still open")]
    ReviewWindowOpen,
    #[msg("Arbitration window is still open")]
    ArbitrationWindowOpen,
    #[msg("Split must be between 0 and 10000 basis points")]
    BadSplit,
    #[msg("No split proposal from the other party")]
    NoProposal,
    #[msg("The proposal changed; check the new split")]
    ProposalChanged,
    #[msg("Vault holds less than the deal amount")]
    VaultShort,
    #[msg("Math overflow")]
    MathOverflow,
    #[msg("Only USDC and SOL are supported")]
    MintNotAllowed,
    #[msg("The split proposal has expired")]
    ProposalExpired,
    #[msg("The arbitration window has closed; only the fallback split applies now")]
    ArbitrationWindowClosed,
    #[msg("The seller's and arbitrator's signed consent to these exact terms is required")]
    ConsentMissing,
    #[msg("The signed consent has expired")]
    ConsentExpired,
    #[msg("An extension must be between 0 and 180 days")]
    BadExtension,
    #[msg("The amendment changes nothing")]
    NothingToAmend,
}

// ------------------------------------------------------------------ tests

#[cfg(test)]
mod tests {
    use super::*;
    const AMT: u64 = 1_000_000_000; // 1000 USDC

    #[test]
    fn release() {
        assert_eq!(simple_split(AMT, 0).unwrap(), (0, 992_500_000, 7_500_000));
    }

    #[test]
    fn refund_like_split_has_no_fee() {
        assert_eq!(simple_split(AMT, 10_000).unwrap(), (AMT, 0, 0));
    }

    #[test]
    fn mutual_70_30() {
        // buyer 700, seller 300 minus 0.75% = 297.75, fee 2.25
        assert_eq!(simple_split(AMT, 7_000).unwrap(), (700_000_000, 297_750_000, 2_250_000));
    }

    // Arbitrator fee 5% = 50 off the top; 950 split as ruled; 0.75% software fee on the seller's part.
    #[test]
    fn arbitrated_buyer_wins_fully_arbitrator_still_paid() {
        assert_eq!(dispute_split(AMT, 10_000, 500).unwrap(), (950_000_000, 0, 50_000_000, 0));
    }

    #[test]
    fn arbitrated_seller_wins_fully_arbitrator_still_paid() {
        // seller 950 - 7.125 fee
        assert_eq!(dispute_split(AMT, 0, 500).unwrap(), (0, 942_875_000, 50_000_000, 7_125_000));
    }

    #[test]
    fn arbitrated_tie() {
        // 475 each; seller pays 0.75% of 475 = 3.5625
        assert_eq!(dispute_split(AMT, 5_000, 500).unwrap(), (475_000_000, 471_437_500, 50_000_000, 3_562_500));
    }

    #[test]
    fn arbitrated_buyer_loses() {
        // 30/70 of 950: buyer 285, seller 665 - 4.9875
        assert_eq!(dispute_split(AMT, 3_000, 500).unwrap(), (285_000_000, 660_012_500, 50_000_000, 4_987_500));
    }

    #[test]
    fn arbitrator_fee_is_the_same_for_every_ruling() {
        for bps in (0..=10_000u16).step_by(250) {
            assert_eq!(dispute_split(AMT, bps, 300).unwrap().2, 30_000_000);
        }
        assert!(dispute_split(AMT, 5_000, 1_001).is_err());
    }

    #[test]
    fn always_sums() {
        for amt in [1u64, 7, 999, 1_000_001, u64::MAX / 3] {
            for bps in (0..=10_000u16).step_by(37) {
                let (b, s, a, f) = dispute_split(amt, bps, 1_000).unwrap();
                assert_eq!(b as u128 + s as u128 + a as u128 + f as u128, amt as u128);
                let (b, s, f) = simple_split(amt, bps).unwrap();
                assert_eq!(b as u128 + s as u128 + f as u128, amt as u128);
            }
        }
    }

    #[test]
    #[cfg(feature = "mainnet")]
    fn mainnet_build_uses_mainnet_usdc() {
        assert_eq!(USDC_MINT.to_string(), "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
    }

    #[test]
    #[cfg(not(feature = "mainnet"))]
    fn devnet_build_uses_devnet_usdc() {
        assert_eq!(USDC_MINT.to_string(), "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU");
    }

    #[test]
    #[cfg(not(feature = "localnet"))]
    fn only_usdc_and_wsol_allowed() {
        assert!(is_allowed_mint(&USDC_MINT));
        assert!(is_allowed_mint(&WSOL_MINT));
        assert!(!is_allowed_mint(&Pubkey::new_unique()));
    }

    #[test]
    fn rejects_bad_split() {
        assert!(simple_split(AMT, 10_001).is_err());
        assert!(dispute_split(AMT, 10_001, 0).is_err());
    }
}

#[cfg(test)]
mod layout_fixtures {
    //! Serialized samples so the JS client can check its decoders.
    use super::*;
    use anchor_lang::{AccountSerialize, Event};
    fn pk(n: u8) -> Pubkey { Pubkey::new_from_array([n; 32]) }

    #[test]
    fn write_fixtures() {
        let deal = Deal {
            deal_id: 42, buyer: pk(1), seller: pk(2), arbitrator: pk(5), mint: pk(3), amount: 500_000_000,
            arbitrator_fee_bps: 300, fallback_buyer_bps: 5000, created_at: 1_700_000_000,
            delivery_deadline: 1_700_600_000, review_period: 259_200, review_deadline: 1_700_900_000,
            arbitration_window: 1_209_600, dispute_opened_at: 1_700_800_000, terms_hash: [9; 32],
            state: DealState::Disputed, proposed_by: pk(2), proposed_buyer_bps: 7000, proposed_at: 1_700_850_000, bump: 254, vault_bump: 253,
            delivery_evidence: [4; 32], dispute_evidence: [6; 32], amend_count: 3,
        };
        let mut acct = Vec::new();
        deal.try_serialize(&mut acct).unwrap();
        let created = DealCreated { deal: pk(7), buyer: pk(1), seller: pk(2), arbitrator: pk(5), mint: pk(3),
            amount: 500_000_000, arbitrator_fee_bps: 300, fallback_buyer_bps: 5000,
            delivery_deadline: 1_700_600_000, terms_hash: [9; 32] }.data();
        let settled = DealSettled { deal: pk(7), kind: 3, to_buyer: 1, to_seller: 2, to_arbitrator: 3, software_fee: 4 }.data();
        let proposed = SplitProposed { deal: pk(7), proposed_by: pk(2), buyer_bps: 7000, expires_at: 1_701_454_800 }.data();
        let hex = |v: &[u8]| v.iter().map(|b| format!("{:02x}", b)).collect::<String>();
        // Consent: fixed inputs -> digest and the seller's message text.
        let terms = ConsentTerms { program: pk(8), deal: pk(7), buyer: pk(1), seller: pk(2), arbitrator: pk(5), mint: pk(3),
            amount: 500_000_000, delivery_period: 604_800, review_period: 259_200, arbitration_window: 1_209_600,
            arbitrator_fee_bps: 300, fallback_buyer_bps: 5000, terms_hash: [9; 32], consent_expires: 1_700_259_200 };
        let digest = consent_digest(&terms);
        let msg = consent_message("seller", &digest, terms.consent_expires);
        let delivered = DealDelivered { deal: pk(7), review_deadline: 1_700_900_000, evidence_hash: [4; 32] }.data();
        let disputed = DisputeOpened { deal: pk(7), opener: pk(1), fallback_at: 1_702_000_000, evidence_hash: [6; 32] }.data();
        let amended = DealAmended { deal: pk(7), amend_count: 4, state: 1, arbitrator: pk(9), extend_by: 86_400,
            new_deadline: 1_700_986_400 }.data();
        let at = AmendTerms { program: pk(8), deal: pk(7), amend_count: 3, state: 1, new_arbitrator: pk(9),
            extend_by: 86_400, consent_expires: 1_700_259_200 };
        let amend = amend_digest(&at);
        let amend_msg = amend_message("buyer", &amend, at.consent_expires);
        std::fs::write("../../app/shared/fixtures.json", format!(
            "{{\"deal\":\"{}\",\"created\":\"{}\",\"settled\":\"{}\",\"proposed\":\"{}\",\"consentDigest\":\"{}\",\"consentMessage\":\"{}\",\"delivered\":\"{}\",\"disputed\":\"{}\",\"amended\":\"{}\",\"amendDigest\":\"{}\",\"amendMessage\":\"{}\"}}",
            hex(&acct), hex(&created), hex(&settled), hex(&proposed), hex(&digest), hex(&msg),
            hex(&delivered), hex(&disputed), hex(&amended), hex(&amend), hex(&amend_msg))).unwrap();
    }
}
