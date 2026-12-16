# Front end: Telegram bot + signing page

One optional way to use the settlement program (`../programs/escrow`). Neither part holds keys or moves funds. Every action is signed by a deal party in their own wallet.

- **`bot/`**: writes deal terms in chat, collects the seller's agreement, links to the signing page, and posts on-chain updates. It messages the chosen arbitrator when a dispute opens.
- **`web/`**: a static signing page (Phantom or Solflare, phone or desktop). It shows each person only the actions they're allowed to take.

## How a deal runs in chat

1. **Verify wallets.** Buyer, seller and arbitrator each send `/wallet THEIR_ADDRESS` and sign a check message on the page (it can't move funds). The arbitrator can also be given as a plain wallet address, with a warning that they haven't agreed through the bot.
2. **Buyer writes the deal:**
   `/escrow 500 USDC @seller 7 @arbitrator arbfee=3 fallback=50 window=14 logo + 3 posts`
   The defaults if left out are `arbfee=3`, `fallback=50` and `window=14`.
3. **Seller and arbitrator agree.** The bot posts the full terms with full wallet addresses. The seller (and the arbitrator, if on Telegram) tap **Agree**. Only then does the buyer get the funding link, which works only from the buyer's verified wallet and expires after 3 days.
4. **Buyer funds.** The bot only reads events Tejime itself emitted, waits for finality, and checks the deal account and vault on-chain against the agreed terms before announcing it.
5. **Delivery and settlement.** The seller marks it delivered. Then the buyer releases, or anyone triggers the seller's payout after 72h. Either side can open a dispute. Both sides can propose a split (open for 7 days) and accept the other's.
6. **Result.** The bot posts the outcome with a link to the transaction.

## Run it

1. Deploy the program (see `../README.md`).
2. Run `../scripts/release.mjs` (see `../README.md`). It generates `web/config.js` and rebuilds `web/app.bundle.js`. Then deploy `app/` to Netlify, which also runs `npm run build`.
3. Create the bot: message @BotFather and send `/newbot`. Paste the token into your host's settings, not into any chat.
4. Copy `.env.example` to `.env` and fill it in.
5. Install and start:
   ```
   npm install
   npm test            # client matches the program layout
   npm run test:chain  # real transactions on a local validator
   npm run bot
   ```
   On Netlify the bot runs as functions (webhook + a poller every minute); locally, `npm run bot` uses long polling. For group chats, open @BotFather, go to `/setprivacy` and set it to Disable.

## Tokens

- **USDC** works directly.
- **SOL** is wrapped automatically when funding. Whoever receives SOL gets a one-tap **Unwrap** button.

## Known gaps

- If the bot is offline when an on-chain event happens, it misses that chat update. The deal itself is unaffected, and `/deal ADDRESS` shows the live status.
- The bot stores its data in a JSON file. Move to SQLite or Postgres as volume grows.
