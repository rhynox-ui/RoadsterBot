# Roadster Buy Bot

Telegram buy alerts for any token on **Core**:

- **memeko.fun tokens before graduation**: every buy on the bonding curve, with bonding %.
- **After graduation**: buys in the token's ArcherSwap pool.
- **Any other Core token**: buys in its pools on ArcherSwap, ShadowSwap, IceCreamSwap (asked directly on the chain) and every
  other pool GeckoTerminal lists for it (SushiSwap, COREx and more). Pools with their own swap format are skipped.
- `all`: one setting for every memeko launch, before and after graduation.

Runs as a Cloudflare Worker with a D1 database. No servers to look after.

## How people use it

Send /help (in the group or in private) for the built-in guide: topic buttons (Get started, Buy alerts, Filters, Alert look, Raids, Protection, Join check & welcome, Moderation, Rules/notes/replies, Posts/log/ids), each a short how-to with examples.

1. Add the bot to the group (or to the channel, as admin).
2. An admin sends `/add` in the group and taps **➕ Add Token**. A private chat with the bot opens.
   (Or start the bot privately and tap **Select a group** / **Select a channel**.)
3. Send the token address (CA). For memeko tokens you can also send `$TICKER`, or `all`.
4. The bot replies **"Now tracking all pairs"** with the settings buttons:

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
| Add Buttons · `/buttons Website - https://…` (one per line, up to 3) | Your own buttons under each alert |
| Pause / Resume · `/pause`, `/resume` | Stop alerts for a while |
| Test Alert · `/test` | Posts a sample alert to preview the look |

In a chat with several tokens, put the token at the end (`/minbuy 50 $ROADSTER`); without it the setting applies to all tokens there.
Also: `/add`, `/remove $TICKER`, `/list`, `/settings`, `/help`. Only chat admins can change anything; the bot checks on every change.

Each alert shows: $ value (and the coin paid), tokens, buyer (CoreScan link) and size (Shrimp → Whale), price, market cap,
holders, bonding % or the DEX, the TX link, the CA, and the buttons **Buy**, **Chart** and **Copy CA**.

## Raids

- **Post any X link** in the group: the bot replies with the post's likes / reposts / replies and buttons
  **⚔️ Start Raid**, **🔒 Raid + Lock**, **🔥 Double targets**, **✖️ Dismiss** (admins only). Once per post per 10 minutes.
  Turn this off with `/autoraid off`.
- Or `/raid <link> 50 30 20 10 45m lock` (likes, reposts, replies, bookmarks, time, lock). Missing values use the chat's
  defaults, set with `/raidset 50 30 20 10 30m` (start: 20 likes, 10 reposts, 10 replies, 30 minutes).
- The raid card has **Like / Repost / Reply / Open post** buttons and progress bars that update by themselves
  (about every 30 seconds). When every target is hit: **Raid complete** + thank-you; when time runs out: **time is up**.
  `/endraid` stops it any time.
- **Lock**: members can't write until the raid ends; the old chat permissions are put back after.
  Needs the bot to be admin with the "Ban users" right.
- Counts come from free public X mirrors (fxtwitter, vxtwitter backup), no X API key.
- Raids never slow down buy alerts: they're checked next to the buy scan, card edits are spaced 30 s apart,
  and buy alerts still post while the chat is locked (the bot is admin).

To see X links that aren't commands, the bot must be **admin** in the group (or turn privacy mode off in @BotFather).

## Group protection (no other bot needed)

Make the bot **admin** with *Delete messages*, *Ban users* and *Restrict members*. Everything is off until an admin turns it on; `/protect` turns on a good set at once. Admins are never filtered. `/protection` shows what's on, and the bot's private menu has a **🛡 Group protection** button with on/off switches.

| What | Commands |
|---|---|
| Join check | `/verify on` (new members tap the right emoji within 5 min or are removed; `/verify on 10` for 10 min). Bots added by members are removed (`/antibot off` to allow). |
| Welcome | `/welcome on`, `/setwelcome Hi {mention}, welcome to {group}!` (`{name}`, `{username}`), `/welcomebuttons Website - https://…`, `/welcomedelete 5m` |
| Anti-spam | `/antilink on` + `/allowlink site.com` / `/removelink`, `/antiscam on` (built-in scam phrases), `/antiforward on`, `/flood 6` (messages per 10 s, then muted 1 h), `/block word` / `/unblock` / `/blocklist`, `/cleanservice on` (delete joined/left notices) |
| Moderation (reply to a message, or add a user id) | `/warn reason`, `/warns`, `/unwarn`, `/resetwarns`, `/mute 1h`, `/unmute`, `/kick`, `/ban`, `/unban`, `/purge`, `/warnlimit 3`, `/warnaction mute\|kick\|ban` |
| Rules and notes | `/setrules …`, `/rules`, `/save ca 0x…` then anyone types `#ca` (or `/get ca`), `/notes`, `/delnote ca`. Reply to a photo/GIF with `/save name` to save media. |
| Auto-replies | `/filter chart https://…`, `/filters`, `/stopfilter chart` |
| Repeating posts | `/schedule 6h text` (every 30 min or more, up to 10), `/schedules`, `/unschedule 1` |
| Admin log | `/setlog -100…` (a channel where the bot is admin; `/id` there shows its id), `/setlog off` |

Group tools run next to the buy scan and never delay buy alerts.

## Deploy from the Cloudflare dashboard

1. Workers & Pages → Create → Import a repository → `rhynox-ui/RoadsterBot`, deploy command `npx wrangler deploy`, press **Deploy**.
   Cloudflare creates the D1 database; the bot creates its tables itself.
2. Worker → Settings → Variables and Secrets → add, as **Secret**: `TELEGRAM_BOT_TOKEN` (from @BotFather) and
   `TELEGRAM_WEBHOOK_SECRET` (any long random text). Optional: `CORE_RPC_URL`, your own Core RPC.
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
