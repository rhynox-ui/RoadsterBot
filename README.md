# Roadster Buy Bot

Telegram buy alerts for any token on **Core**:

- **memeko.fun tokens before graduation**: every buy on the bonding curve, with bonding %.
- **After graduation**: buys in the token's ArcherSwap pool.
- **Any other Core token**: buys in its pools on ArcherSwap, ShadowSwap, IceCreamSwap (asked directly on the chain) and every
  other pool GeckoTerminal lists for it (SushiSwap, COREx and more). Pools with their own swap format are skipped.
- `all`: one setting for every memeko launch, before and after graduation.

Runs as a Cloudflare Worker with a D1 database. No servers to look after.

## How people use it

Send /help (in the group or in private) for the built-in guide: topic buttons (Get started, Buy alerts, Filters, Alert look), each a short how-to with examples.

1. Add the bot to the group (or to the channel, as admin).
2. An admin sends `/add` in the group and taps **➕ Add Token**. A private chat with the bot opens.
   (Or start the bot privately and tap **Select a group** / **Select a channel**.)
3. Send the token address (CA). For memeko tokens you can also send `$TICKER`, or `all`.
4. The bot replies **"Now tracking all pairs"** with the settings buttons:

The Telegram menu shows the everyday commands; everything below also works as a button or when typed.

| Setting (button or group command) | What it does |
| --- | --- |
| Gif / Media · `/media` (reply to a GIF/video/photo, or `/media off`) | Shown on every alert |
| Min Buy · `/minbuy 15` | Smaller buys are not posted |
| Whale · `/whale 1000` or `off` | Buys this big get the 🐋 WHALE BUY header |
| Min / Max MCap · `/minmcap 10k`, `/maxmcap 1m` | Only post buys inside this market-cap range |
| Curve + DEX · `/source all\|curve\|dex` | Before graduation, after, or both |
| Sell Alerts · `/sells on\|off` | Also post sells (off by default) |
| Ignore MEVs · `/mev on\|off` | Skip wallets that buy and sell in the same block (on by default) |
| Emoji · `/emoji 🔥` and Step · `/step 20` | The bar: one emoji per *Step* dollars (max 60) |
| Show Price / MCap / Holders · `/price`, `/mcap`, `/holders on\|off` | Lines on the alert |
| Add Buttons · `/buttons Website - https://…` (one per line, up to 6) | Your own buttons under each alert |
| Pause / Resume · `/pause`, `/resume` | Stop alerts for a while |
| Test Alert · `/test` | Posts a sample alert to preview the look |

In a chat with several tokens, put the token at the end (`/minbuy 50 $ROADSTER`); without it the setting applies to all tokens there.
Also: `/add`, `/remove $TICKER`, `/list`, `/settings`, `/help`. Only chat admins can change anything; the bot checks on every change.

**Raids**

- **Post any X link** in the group: the bot replies with the post's likes / reposts / replies and buttons
  **⚔️ Start Raid**, **🔒 Raid + Lock**, **🔥 Double targets**, **✖️ Dismiss** (admins only), with **20 min / 30 min / 1 hour** to pick first. When the raid starts, the offer and
  the message with the link are deleted (the bot needs the "Delete messages" right). Once per post per 10 minutes.
  Turn this off with `/autoraid off`.
- Without a time, `/raid <link>` shows the same time buttons. With one it starts at once:
  `/raid <link> 50 30 20 10 45m lock` (likes, reposts, replies, bookmarks, time, lock). Missing values use the chat's
  defaults, set with `/raidset 50 30 20 10 30m` (start: 20 likes, 10 reposts, 10 replies, 30 minutes).
- The raid card has **Like / Repost / Reply / Open post** buttons and progress bars that update by themselves
  (about every 30 seconds). When every target is hit: **Raid complete** + thank-you; when time runs out: **time is up**.
  **🛑 Cancel raid** on the card (admins only), `/cancelraid` or `/endraid` stops it any time.
- A running raid stays at the bottom: when people or buy alerts post below it, the bot posts the card again without a
  sound and deletes the old one, at most every 30 seconds. In a quiet chat it stays where it is.
- **Lock**: members can't write until the raid ends; the old chat permissions are put back after.
  Needs the bot to be admin with the "Ban users" right.
- Counts come from free public X mirrors (fxtwitter, vxtwitter backup), no X API key.
- Raids never slow down buy alerts: they're checked next to the buy scan, card edits are spaced 30 s apart,
  and buy alerts still post while the chat is locked (the bot is admin).

To see X links that aren't commands, the bot must be **admin** in the group (or turn privacy mode off in @BotFather).

**Group protection** (off until an admin turns it on; the bot must be admin with Delete messages and Ban users):
- `/protect` turns on the recommended set: join check (new members tap an emoji), no bots added by members, anti-scam, anti-link
  (also in edited messages), flood limit, no join/left notices. `/protection` shows it; the private menu has a button for each.
- `/portal @channel` makes a public channel the way into a **private** group: tap to verify, tap an emoji in private, get a link that
  works once for 10 minutes. It never asks for a phone number, login code, QR scan or wallet.
- Moderation by reply: `/warn`, `/mute 1h`, `/kick`, `/ban`, `/purge`; `/warnlimit`, `/warnaction`; `/setlog` for an admin log.
- `/setwelcome`, `/welcomebuttons`, `/setrules`, `/rules`, `/schedule 6h text`.

**Quick replies** (anyone can ask; the command or just the word): `/ca`, `/buy` and `/chart` come from the token, and every alert
button answers too (a button called Website = `/website`). Admins add more with `/filter website https://…` (or `/filter faq` as a
reply to a message), list them with `/filters` and remove them with `/stopfilter website`. They show at the top of that group's `/` menu.

**Game leaderboard** (anyone can ask): `/leaderboard` shows the Roadster game's top drivers with buttons for free mode and tournaments,
`/leaderboard tournament` opens the tournaments, `/leaderboard name` shows one driver. It reads the website's public numbers.

**Stickers** (anyone): `/stickers` links the two Roadster packs (live and normal). The bot makes them once, from the ready uploads on the website.

**Game news** (admins): `/gamenews on` or `off`. Posts when new Story chapters open, yesterday's quickest in the job of the day, when someone takes a city's record, one hour before a tournament that has players, when final results are in,
and last week's top three. At most 5 posts a day, one a minute, none during a raid. It is on in the project's own group and off everywhere else.

**Trading** (private chat only, off until the `WALLET_SECRET` secret is set)

- `/start` opens trading. `/trade`, or just send a token address, its memeko / explorer / chart link or `$TICKER`: a card with the token's logo, price, market cap, liquidity, holders, what you hold,
  and buttons for amount, slippage, **BUY / SELL**, chart and PnL. Also `/positions`, `/wallet`, `/withdraw`.
- `/admin` (only the Telegram id saved as `admin:id` in the `meta` table, or without one whoever created the project's group; nobody else sees it or gets an answer): people, wallets, trades, fees earned, most traded tokens and the
  admin wallet. Totals only, and users' coins can't be touched from it. 🔗 Pairs puts RoadsterPairSwap on Core from the owner's own bot wallet (`src/trade/pairdeploy.ts`). What happens in the bot is also sent there, at most one message a minute (a button turns it off).
- Who answers a private message is decided in one place, `src/trade/route.ts`: a command always means the same and closes open
  questions; else the newest open question gets the message; else a token opens its card; else a hint with the menu.
- memeko's curve before graduation; after it, the best price of ArcherSwap (both routers), IceCreamSwap, ShadowSwap, OpenEx,
  LFGSwap and SushiSwap v2. Not included: v3-style pools (SushiSwap v3, IceCreamSwap v3, COREx, Molten).
- Each person gets a wallet, and can add more (up to 20) and switch between them. Every card, trade, fee and withdrawal stays with the wallet it was opened for. Each key is saved encrypted (AES-256-GCM) and can be exported. People can also import a wallet they already have (Wallet → Import wallet): only there does the bot ask for a private key, it deletes that message at once, and it refuses recovery phrases.
- Withdraw: first CORE or "My tokens". My tokens lists every token in the wallet, also those sent in from outside: the bot reads the Transfer events of the chain (`src/trade/found.ts`). Names that are a link or an offer (scam airdrops) are left out; pasting the address still works. CORE or any token goes to any address or your own other wallet: 25%, 50%, 100% or a typed amount, always with an exact yes. No bot fee.
- My fleet (`/fleet`): one person, many of their own wallets. "Make it 20" adds only the wallets that are missing. Tick some or all, then buy, sell or withdraw CORE or a token with all of them after one summary and one yes: the same amount for each, or `1=20 2=15 3-6=10`. Withdraw and Distribute ask one thing per page ("Step 2 of 4"): the wallets, CORE or a token, the amount, the address, then the summary. `/withdraw` starts there for everybody with more than one wallet. "Distribute" (`/distribute`) shares CORE or any token from the mother wallet (Wallet 1, or another one picked there): tick who gets it, tap 25%, 50% or Max (split equally, the mother wallet counts too when it is ticked) or type an amount, then one summary and one yes. Five wallets trade at a time; when a tap runs out of time, the every-minute job goes on (`src/trade/fleet.ts`). Each wallet makes at most one trade per order; failed ones are listed and can be tried again. The 1% fee applies to each buy and sell; moving CORE or tokens has none.
- Every page has ⬅️ Back: the bot remembers the pages a person came through (`src/trade/nav.ts`), never an action.
- Delete wallets (`src/trade/remove.ts`): one, the ticked ones or the whole fleet (2–20). Wallet 1 can go too, by itself or ticked: a new empty Wallet 1 takes its place at once, as trades and referral earnings need one, and Undo puts the old one back as Wallet 1 if the new one is still unused. "New Wallet 1 now" is for a key that is not safe: it works with coins in the wallet, and the old one moves to a free number so they can be taken out. Wallets with coins are left out unless the person chooses to delete them with the coins, after a warning that names what is inside; nothing is deleted while an order runs, and a deleted wallet can come back for 30 days (`trade_gone`); then its key is removed for good.
- Export many wallets: all of them (Export key → All my wallets in one file) or the ticked ones (My fleet → Export keys). A CSV inside an AES-256 ZIP with a random password sent apart, or a plain CSV. Both messages delete themselves after 5 minutes; nothing is saved or logged (`src/trade/export.ts`).
- Many wallets on one token: each gets the price left after the ones before it and they go out in order, so they don't turn each other down. A trade the chain turned down is tried again with a new price, three times at most and never below the price agreed to.
- memeko tokens of the BOW, NEKO and USDT pairs are bought and sold with CORE through RoadsterPairSwap (`PAIR_SWAP` in `src/trade/engine.ts`, source in the Roadster repository). Until it is deployed (`/admin` → 🔗 Pairs, or the website's admin page) they simply have no market here. Buy alerts for these pairs are not covered.
- MEV protection: Core has no private way to send, so the first try allows 1% slippage at most; only a retry uses the person's own setting.
- Auto buy (`/autobuy`): off until the person turns it on. With their saved setup (CORE per wallet, wallets, slippage), a token address or link pasted by itself in the private chat is bought at once. Never for an answer to a question, a `$TICKER`, a forwarded or longer text, or a link from a group. It asks first when the same token was pasted in the last 2 minutes or the order moves the price more than 25% (`src/trade/auto.ts`).
- Bot fee: 1% of each buy and sell, at most $60, to the project wallet. `TRADE_FEE_BPS` changes it (100 = 1%, 0 = none).
- Refer & earn (`/referral`, link `?start=r_<code>`): 20% of the bot fee of each trade goes from the trader's wallet straight to the wallet of whoever brought them, right after the trade. Only for people who haven't traded here yet; the first link counts.
- One tap is at most one transaction. A trade that was cut off is finished by the every-minute job, never sent again.
- Trading has its own code (`src/trade`), tables and buttons. If it is off or fails, alerts, raids and protection keep running.
- Logos: memeko or the Roadster site, else CoinGecko / GeckoTerminal, else an icon made from the address.

Each alert shows: $ value (and the coin paid), tokens, buyer (CoreScan link) and size (Shrimp → Whale), price, market cap,
holders, bonding % or the DEX, the TX link, the CA with the **Buy** link under it, the **Copy CA** button and the group's own buttons.

## Deploy from the Cloudflare dashboard

1. Workers & Pages → Create → Import a repository → `rhynox-ui/RoadsterBot`, deploy command `npx wrangler deploy`, press **Deploy**.
   Cloudflare creates the D1 database; the bot creates its tables itself.
2. Worker → Settings → Variables and Secrets → add, as **Secret**: `TELEGRAM_BOT_TOKEN` (from @BotFather) and
   `TELEGRAM_WEBHOOK_SECRET` (any long random text). Optional: `CORE_RPC_URL`, your own Core RPC.
   For trading: `WALLET_SECRET`, a long random text (32+ characters). It locks every trading wallet: keep a safe copy and
   **never change it**, or the wallets can't be opened. Optional: `COINGECKO_API`, for more token info and logos.
3. Open `https://<worker-address>/setup` once. You should see "Buy bot connected to Telegram ✅".

Secrets are never written in this repository. Never paste them in a chat.

## How it works

- Cron every minute. Each run checks Core every ~4 seconds for ~50 seconds, so alerts arrive within seconds.
- Reads memeko's curve events (`TokensPurchased`, `TokensSold`, `CurveInitialized`, `TokenGraduated`) and the `Swap` events of
  the watched pools (Uniswap v2, Solidly, v3 and Pancake v3 formats). A buy = the token came out of the pool.
- Price and bonding % on the curve come from the trade itself and equal the contract's own numbers.
- Dollar values: USDT and USDC = $1; CORE from the ArcherSwap WCORE/USDT pool; other coins from GeckoTerminal.
- Market cap = price × total supply. Holders of memeko tokens are counted from the token's transfers (no curve, pool, vault or
  burned tokens); holders of other tokens come from GeckoTerminal, and the line is hidden when it has no number.
- The first run reads all memeko launches; `$TICKER` works for every launch after about 10 minutes. Token addresses work at once.
- Each buy is posted once per chat, max 15 alerts per chat per minute (Telegram limits).

## Develop

```bash
npm ci
npm run typecheck
npm test
```
