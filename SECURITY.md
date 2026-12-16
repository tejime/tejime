# Security

## Reporting a vulnerability

Report it privately on GitHub (the repository's **Security** tab → **Report a vulnerability**), or email **security@tejime.io** with a description, the affected component (program, bot or page) and steps to reproduce. Please don't open a public issue or post details until we've had a chance to fix it.

We aim to reply within 3 days. While Tejime runs on Solana devnet there is no paid bounty; one will be announced (with scope and rewards) before mainnet.

## Scope

| Component | Where |
|---|---|
| Settlement program | `programs/escrow`, deployed at the address in `deploy.json` |
| Telegram bot | `app/bot`, `app/netlify/functions` (@tejimebot) |
| Signing page | `app/web` (tejime.io) |

Out of scope: Solana, Anchor, SPL Token, wallet apps, Telegram and Netlify themselves; spam or social-engineering reports with no code fault.

## Upgrade authority

Until the program is locked, its upgrade key can change it. The page and bot show the current status and the key's address. After the lock, fixes ship as a new program that users opt into; existing deals keep running on the old one.

## Reviews

- The self-review, the independent audit and the fix log are kept with the project documents.
- `node scripts/release.mjs` prints the SHA-256 of each release build. Check it against the on-chain program with `solana program dump`.
