# Deal settlement program (Solana)

[![Tests](https://github.com/tejime/tejime/actions/workflows/tests.yml/badge.svg)](https://github.com/tejime/tejime/actions/workflows/tests.yml) [![CodeQL](https://github.com/tejime/tejime/actions/workflows/codeql.yml/badge.svg)](https://github.com/tejime/tejime/actions/workflows/codeql.yml)

An open-source Solana program that holds a buyer's payment until the deal settles by its rules. There's no admin and no operator key. Anyone can call the program directly. The Telegram bot and web page in `app/` are one optional front end.

## Deal flow

```
create_deal (buyer funds. The seller and the arbitrator must each have signed a
             consent to these exact terms; the program checks both signatures.
             Delivery period 1 hour to 180 days, counted from funding)
   │
   ├─ mark_delivered (seller, optional proof fingerprint) ─► review window (72h by default)
   │     ├─ release (buyer) ──────────────► seller paid
   │     ├─ claim_after_review (anyone*) ─► seller paid if the buyer stayed silent
   │     └─ open_dispute (either side, optional evidence fingerprint)
   │            ├─ resolve_dispute (chosen arbitrator, only inside the window) ─► any split
   │            └─ fallback_settle (anyone*, after the window) ─► agreed fallback split
   │
   ├─ refund_after_deadline (anyone*) ─► never delivered: 100% back to the buyer
   ├─ cancel_by_seller (seller) ────────► 100% back, before any dispute
   ├─ propose_split + accept_split (buyer ⇄ seller) ─► agreed split, even mid-dispute
   │    revoke_split (proposer). A proposal lasts 7 days and is cleared when the deal
   │    is marked delivered or disputed.
   └─ amend_deal (buyer + seller, both signed) ─► push the running deadline back
        and/or replace the arbitrator (the new arbitrator signs too), in any state

* Once its time has come, anyone can send it. Where the money goes is fixed by the
  deal, so this only stops funds locking if a party loses their keys.
```

## Control-key audit

| Control point | Status |
|---|---|
| Admin / owner account | **None.** There's no config account and no admin field. |
| Pause / freeze switch | **None.** |
| Fee setter | **None.** `FEE_BPS` and `FEE_WALLET` are constants in the code. Changing them means deploying a new program version. |
| Fee collection | Split off **in the same transaction** at settlement, straight to `FEE_WALLET`'s token account. No vault accumulates fees, and there's nothing to withdraw. |
| Admin override of a deal | **None.** Only the buyer, the seller, or the arbitrator they chose can make choices, each limited to its own instructions. The three time-based payouts can be triggered by anyone, but their destinations are fixed. |
| Relayer / co-signer | **None.** Every instruction is signed by a deal party. The bot and page never sign. |
| Arbitrator | Any wallet the parties agree on, per deal. It must be a third wallet. Its fee (max 10%) goes 100% to it. The operator takes no share and keeps no arbitrator list. |
| Arbitrator never acts | The arbitrator can rule only inside the arbitration window (1–90 days). After it, the fallback split agreed upfront applies, and anyone can trigger it. Mutual settlement stays available throughout, so funds can't lock forever. |
| Upgrade authority | **Until it is removed, whoever holds it can change the program and so control every open deal.** On devnet it is a test key. It **must be removed for mainnet** after the audit: `solana program set-upgrade-authority <PROGRAM_ID> --final`. New features ship as a new program (v2) that users opt into, never as an upgrade under existing deals. |
| Frontend dependence | None. The IDL (`idl.json`) and the client (`app/web/escrow-client.js`) are public, and anyone can build their own front end or call the program from a script. |

## Fees

| Event | Buyer | Seller | Arbitrator | Software fee |
|---|---|---|---|---|
| Release / claim | — | amount − 0.75% | — | 0.75% of amount |
| Refund / cancel | 100% | — | — | none |
| Mutual or fallback split | their share | their share − 0.75% | — | 0.75% of the seller's share |
| Arbitrated | their share of the rest | their share of the rest − 0.75% | agreed % of the deal, off the top | 0.75% of the seller's share |

The arbitrator's fee is the same whatever they decide, so no ruling pays them more than another. Example: 1,000 USDC arbitrated 30/70 with a 5% arbitrator fee → arbitrator 50; of the remaining 950, buyer 285 and seller 665 − 4.9875 = 660.0125; software fee 4.9875. A 100/0 ruling gives the buyer 950 and the arbitrator 50.

## Consent

A deal can't be created on behalf of someone who didn't agree to it. The seller and the arbitrator each sign, in their own wallet, a short message:

```
Tejime deal consent v1
Role: seller
Deal digest: <64 hex characters>
Valid until (unix): <time>
```

The digest is SHA-256 over `tejime-consent-v1`, the program ID, the deal address (which fixes the buyer and deal ID), the seller, arbitrator and token, and the amount. It also covers the delivery, review and arbitration periods, the arbitrator fee, the fallback split, the terms hash and the expiry (`consent_digest` in `lib.rs`, `consentDigest` in the client; a shared test checks they match byte for byte). The buyer's funding transaction carries both signatures in Ed25519 signature-check instructions placed before `create_deal`. `create_deal` rebuilds both messages from its own arguments and refuses (`ConsentMissing`, `ConsentExpired`) unless both signatures are present, by the right keys, over exactly those messages. Signing moves no funds.

## Evidence

`mark_delivered` and `open_dispute` take an optional 32-byte fingerprint (all zeros for none). The page fills it with the SHA-256 of a file the party picks; the file itself never leaves their device and is shared with the other side or the arbitrator off-chain. The fingerprints are stored on the deal and in the events, so anyone can later check that a file shared in the chat is exactly the one that was attached. Nothing private goes on-chain.

## Amendments

Buyer and seller can change an open deal together with `amend_deal`:

- **Extend the running deadline** by up to 180 days per amendment: the delivery deadline (funded), the review window (delivered) or the arbitrator's deadline (disputed). A deadline that has already passed is extended from now.
- **Replace the arbitrator**, in any state, including mid-dispute. The new arbitrator must sign too and is bound to the deal's agreed fee. The old arbitrator can't rule from then on.

One party sends the transaction; the other party (and a new arbitrator) sign this message in their wallets, carried as Ed25519 instructions like the deal consent:

```
Tejime deal amendment v1
Role: seller
Amendment digest: <64 hex characters>
Valid until (unix): <time>
```

The digest is SHA-256 over `tejime-amend-v1`, the program ID, the deal address, the deal's amendment count and current state, the new arbitrator, the extension and the expiry (`amend_digest` / `amendDigest`). Because it covers the amendment count and state, a signed amendment can be used once, and only in the state it was signed for. The page collects signatures through a link; the bot posts progress in the deal chat.

## Seller cancel after delivery

The seller can cancel any time before a dispute, including after marking the deal delivered. Cancelling always refunds the buyer **in full, with no fee**, so it can only cost the seller. It exists so a seller who can't or won't complete the deal can hand the money back without waiting for the deadline.

## Supported tokens

`create_deal` accepts only **USDC** and **wrapped SOL** on the classic SPL Token program (error `MintNotAllowed` otherwise). This blocks tokens a deal party could create with freeze or pull-back powers.

**Issuer risk:** Circle, which issues USDC, can freeze any USDC account, including a deal's vault. A frozen vault can't pay out until Circle unfreezes it, and no program can move frozen tokens, so there is no on-chain fix. If it happens: the deal stays exactly as it is (its deadlines still run, but any payout fails until the freeze is lifted); the parties contact Circle with the deal and vault addresses; once unfrozen, the normal paths (including the time-based ones) work again. Tejime has no key that could help either way. Parties who don't want this risk should use SOL, which has no issuer who can freeze it. The deal page shows this warning on USDC deals. Build features:

| Build | Allowed mints |
|---|---|
| default (devnet) | devnet USDC `4zMM…DncDU`, wSOL |
| `--features mainnet` | mainnet USDC `EPjF…Dt1v`, wSOL |
| `--features localnet` | any mint (local tests only, never deploy) |

## Tests

- `cargo test`: math, layout and token-allowlist unit tests (14), including the arbitration matrix (0%, 30%, 50%, 100%).
- `cd app && npm test`: checks that the JS client matches the program's IDL and data layout.
- `cd app && npm run test:chain`: **15 real-transaction tests** on a local validator running the compiled program. They cover release, cancel, refund, mutual split during a dispute, arbitration, the SOL wrap/unwrap path, and the guardrails: wrong signer, a bad arbitrator, fee cap, proposal tampering, early fallback or claim, and fees sent to the wrong wallet.

```
(cd programs/escrow && cargo build-sbf --features localnet)
solana-test-validator --reset --bpf-program $(jq -r .programId deploy.json) target/deploy/escrow.so
cd app && npm install && npm run test:chain
```

`cd app && node tests/timeline.js` runs the compiled program in LiteSVM with a movable clock. It covers every time-based path succeeding and failing at its boundary: claim after review, refund after the deadline, the last second the arbitrator can rule, fallback, the delivery-deadline cap, proposal expiry and withdrawal, no cancel during a dispute, evidence fingerprints, and amendments (extending each kind of deadline, replacing the arbitrator mid-dispute, and refusing missing, forged, replayed or stale signatures).

`node tests/bot-spoof.js` (with `tests/fake-emitter` loaded) checks that fake events from another program never reach the chat. `node tests/bot-flow.js` covers wallet proof, agreement, buyer-bound funding links, evidence announcements and amendments (signature checks, one announcement per signature, following a replaced arbitrator).

`cd app && node tests/mint-allowlist.js` (against the default build) checks that a made-up token is refused and wSOL works. `npm run build` rebuilds the page bundle (`web/app.bundle.js`).

## Deploying your own copy

All addresses live in one file, `deploy.json`. Don't edit IDs by hand anywhere else: `scripts/release.mjs` writes them everywhere, builds, and checks.

1. Create a program keypair on your own machine (`solana-keygen new -o program.json`) and choose your fee wallet. Keep the upgrade authority on a hardware wallet or multisig.
2. Prepare the release. It refuses to finish if anything is inconsistent:
   ```
   node scripts/release.mjs --cluster mainnet --program-keypair program.json \
     --fee-wallet <FEE_WALLET> --rpc https://<your paid RPC URL>
   ```
   It validates the inputs, then writes `deploy.json`, `lib.rs`, `Anchor.toml`, `idl.json`, `app/web/config.js` and the page's security policy (so your RPC is allowed). It builds the program with the right features and rebuilds the page bundle. Then it scans the project and bundle for old IDs, other-cluster endpoints and stray keypairs. Last, it runs the built program to confirm its address, fee wallet and USDC mint. It prints the program's SHA-256 and the exact deploy, verify and lock commands. It also writes `release.json`, with the addresses, program SHA-256, toolchain and crate versions and git commit, for anyone checking the release. On mainnet it also refuses code or pages that still mention a test wallet or test key.
3. Deploy (about 2.2 SOL of rent for a ~300 KB program, plus a temporary buffer of similar size), then check the on-chain program hash matches the printed one. For a hash an auditor can reproduce on their own machine, build with [solana-verify](https://github.com/Ellipsis-Labs/solana-verifiable-build) instead.
4. **Mainnet only:** after the audit and launch checks, lock it with `--final` and confirm `solana program show` reports no authority. Until then, the page and bot tell users the program isn't locked and who holds the key.

The bot reads its cluster and program from the same generated config. If its environment sets `CLUSTER` or `PROGRAM_ID` to anything different, it refuses to start. The current devnet ID and fee wallet (see `deploy.json`) are test keys.

## Wording

FINTRAC can treat *advertising* money services as operating one. Describe this as **software**: an open-source settlement program and a front end for it. Don't market it as "escrow protection", "we keep your funds safe" or "our arbitrators". The bot and page copy already follow this.

This isn't legal advice. Have a Canadian fintech lawyer review the final design before mainnet.

## Licence and security

Apache License 2.0 (see `LICENSE`). To report a vulnerability, see `SECURITY.md`. Privacy and terms pages: `app/web/privacy.html`, `app/web/terms.html`.
