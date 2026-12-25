// The in-bot guide: /help shows topic buttons; each opens a short how-to page (edited in place).

export interface GuidePage {
  key: string;
  button: string;
  title: string;
  lines: string[];
}

export const GUIDE: GuidePage[] = [
  {
    key: "start",
    button: "🚀 Get started",
    title: "🚀 Get started",
    lines: [
      "<b>1. Add the bot</b>",
      "Open the bot in private, tap <b>➕ Add to Group</b> (or <b>📢 Add to Channel</b>) and pick your chat.",
      "",
      "<b>2. Make it admin</b>",
      "In the group: Settings → Administrators → add the bot. Turn on:",
      "• <b>Delete messages</b> (spam, flood, purge)",
      "• <b>Ban users</b> (kick, ban, join check)",
      "• <b>Restrict members</b> (mute, join check)",
      "",
      "<b>3. Add your token</b>",
      "Send /add in the group and tap <b>➡️ Add Token</b>, or send <code>/add 0x…</code> with the token address.",
      "",
      "<b>4. Turn on protection</b>",
      "Send /protect. Done: buy alerts and protection are running.",
      "",
      "💡 Only group admins can change settings. Everyone can use /rules, /notes and #notes.",
    ],
  },
  {
    key: "buys",
    button: "🟢 Buy alerts",
    title: "🟢 Buy alerts",
    lines: [
      "The bot posts every buy of your token on Core: on the memeko.fun curve and on ArcherSwap, ShadowSwap, IceCreamSwap, SushiSwap and other pools.",
      "",
      "<b>Add a token</b>",
      "<code>/add 0x…</code> (the token address)",
      "<code>/add $ROADSTER</code> (memeko tokens by ticker)",
      "<code>/add all</code> (every new memeko launch)",
      "",
      "<b>Manage</b>",
      "/list: tokens in this chat",
      "<code>/remove $ROADSTER</code>: stop a token",
      "/pause and /resume: stop or restart alerts",
      "/test: send a sample alert to see the look",
      "/settings: see everything set for the token",
      "",
      "<b>Easier way</b>",
      "In the bot's private chat, tap a token to change any setting with buttons.",
      "",
      "💡 Several tokens here? Put the ticker last: <code>/minbuy 50 $ROADSTER</code>",
    ],
  },
  {
    key: "filters",
    button: "🎚 Filters",
    title: "🎚 Filters: which buys are posted",
    lines: [
      "<code>/minbuy 15</code>: skip buys under $15",
      "<code>/whale 1000</code>: big header for buys over $1,000 (<code>/whale off</code> to hide)",
      "<code>/minmcap 10k</code>: only when market cap is above $10k",
      "<code>/maxmcap 1m</code>: only when market cap is below $1M",
      "<code>/source all</code>, <code>curve</code> or <code>dex</code>: where buys come from",
      "<code>/sells on</code>: also post sells (off by default)",
      "<code>/mev on</code>: skip MEV bot trades",
      "",
      "Amounts can be written <code>500</code>, <code>10k</code> or <code>1m</code>.",
    ],
  },
  {
    key: "look",
    button: "🎨 Alert look",
    title: "🎨 How alerts look",
    lines: [
      "<code>/emoji 🔥</code>: the emoji in each alert",
      "<code>/step 20</code>: one emoji for every $20 bought",
      "/media: reply to a GIF, video or photo with /media to show it on every alert (<code>/media off</code> to remove)",
      "<code>/price on</code>, <code>/mcap on</code>, <code>/holders on</code>: show or hide these lines",
      "",
      "<b>Your own buttons</b> (up to 3, one per line):",
      "<code>/buttons Website - https://roadsterx.site",
      "Telegram - https://t.me/yourgroup</code>",
      "<code>/buttons off</code> removes them.",
      "",
      "Send /test to see the result.",
    ],
  },
  {
    key: "raids",
    button: "⚔️ Raids",
    title: "⚔️ Raids on X",
    lines: [
      "A raid asks the group to like, repost and reply to an X post, with a live progress bar.",
      "",
      "<b>Easiest</b> (the bot must be admin)",
      "Post any X link in the group. The bot shows the post's numbers and buttons; an admin taps <b>Start Raid</b>.",
      "",
      "<b>By reply</b> (works even when the bot isn't admin)",
      "Send /raid, then reply to the bot's question with the X link.",
      "Or reply to any message that has an X link with /raid.",
      "",
      "<b>With a command</b>",
      "<code>/raid https://x.com/… 50 30 20</code>",
      "= 50 likes, 30 reposts, 20 replies.",
      "Add a 4th number for bookmarks, <code>45m</code> for the time, <code>lock</code> to mute the chat until it's done.",
      "",
      "/endraid: stop the raid",
      "<code>/raidset 50 30 20 10 30m</code>: default targets for this group",
      "<code>/autoraid off</code>: stop offering raids on X links",
      "",
      "💡 Raids never mute anyone unless you add <code>lock</code>. Buy alerts keep posting during raids.",
    ],
  },
  {
    key: "protect",
    button: "🛡 Protection",
    title: "🛡 Protection (anti-spam)",
    lines: [
      "<b>Quick start:</b> send /protect. It turns on the join check, anti-scam, anti-link, the flood limit and deletes join/left notices.",
      "/protection shows what's on. Admins are never filtered.",
      "",
      "<b>Anti-link</b>",
      "<code>/antilink on</code>: delete links from members",
      "<code>/allowlink site.com</code>: allow a site (X, memeko, CoreScan, GeckoTerminal and Telegram are allowed already)",
      "<code>/removelink site.com</code>: stop allowing it",
      "",
      "<b>Anti-scam and blocked words</b>",
      "<code>/antiscam on</code>: delete common scam lines (\"dm me\", \"validate your wallet\", \"seed phrase\" …)",
      "<code>/block word</code>, <code>/unblock word</code>, /blocklist",
      "Deleted scam messages also give the sender a warning.",
      "",
      "<b>Other</b>",
      "<code>/antiforward on</code>: delete forwarded messages",
      "<code>/flood 6</code>: more than 6 messages in 10 seconds = muted 1 hour (<code>/flood off</code>)",
      "<code>/cleanservice on</code>: delete \"joined\" / \"left\" notices",
      "<code>/antibot off</code>: let members add bots (they are removed by default)",
      "",
      "💡 You can also switch these with buttons: bot's private chat → your group → 🛡 Group protection.",
    ],
  },
  {
    key: "join",
    button: "👋 Join check & welcome",
    title: "👋 Join check and welcome",
    lines: [
      "<b>Join check (stops bots)</b>",
      "<code>/verify on</code>: new members are muted and must tap the right emoji.",
      "They have 5 minutes; wrong tap or no tap = removed (they can join again).",
      "<code>/verify on 10</code>: give 10 minutes. <code>/verify off</code> to stop.",
      "People added by an admin skip the check.",
      "",
      "<b>Welcome message</b>",
      "<code>/welcome on</code> or <code>/welcome off</code>",
      "<code>/setwelcome Hi {mention}, welcome to {group}! Read /rules</code>",
      "You can use {mention}, {name}, {username} and {group}. <code>/setwelcome reset</code> for the default.",
      "<code>/welcomebuttons Website - https://roadsterx.site</code>: buttons under it (up to 3, one per line)",
      "<code>/welcomedelete 5m</code>: delete the welcome after 5 minutes (<code>off</code> to keep)",
      "",
      "💡 If rules are set, the welcome gets a 📜 Rules button.",
    ],
  },
  {
    key: "mod",
    button: "🔨 Moderation",
    title: "🔨 Moderation",
    lines: [
      "<b>Reply to the person's message</b> with the command (or add their user id after it).",
      "",
      "<code>/warn reason</code>: give a warning",
      "<code>/mute 1h</code>: mute for a time (<code>10m</code>, <code>2h</code>, <code>1d</code>); no time = until unmuted",
      "/unmute",
      "/kick: remove (they can join again)",
      "/ban and /unban",
      "/purge: reply to the first message to delete; everything from it to now is deleted",
      "",
      "<b>Warnings</b>",
      "/warns: see someone's warnings (anyone)",
      "/unwarn: remove one · /resetwarns: clear all",
      "<code>/warnlimit 3</code>: how many warnings before action",
      "<code>/warnaction mute</code>, <code>kick</code> or <code>ban</code>: what happens then (mute = 1 day)",
      "",
      "💡 Add a reason after the command: <code>/ban scam links</code>. Admins can't be targeted.",
    ],
  },
  {
    key: "notes",
    button: "🗒 Rules, notes, replies",
    title: "🗒 Rules, notes and auto-replies",
    lines: [
      "<b>Rules</b>",
      "<code>/setrules 1. Be nice 2. No spam</code> (or reply to a message with /setrules)",
      "/rules: anyone can see them · /clearrules",
      "",
      "<b>Notes</b> (saved answers anyone can call)",
      "<code>/save ca 0x9bef…e7fe</code>",
      "Then anyone types <code>#ca</code> (or <code>/get ca</code>) and the bot posts it.",
      "Reply to a photo or GIF with <code>/save logo</code> to save media.",
      "/notes: list them · <code>/delnote ca</code>: remove",
      "",
      "<b>Auto-replies</b> (the bot answers a word)",
      "<code>/filter chart https://roadsterx.site/…</code>",
      "Whenever someone writes \"chart\", the bot replies with the link (at most once every 30 seconds).",
      "/filters: list them · <code>/stopfilter chart</code>: remove",
    ],
  },
  {
    key: "more",
    button: "⏰ Posts, log & ids",
    title: "⏰ Repeating posts, admin log, ids",
    lines: [
      "<b>Repeating posts</b>",
      "<code>/schedule 6h Buy $ROADSTER on memeko.fun</code>",
      "Posts it every 6 hours (every 30m or more, up to 10 posts).",
      "/schedules: list them with their number",
      "<code>/unschedule 1</code>: remove post #1",
      "",
      "<b>Admin log</b> (a record of bans, mutes and deleted spam)",
      "1. Make a private channel and add the bot as admin",
      "2. Send /id in that channel to get its id",
      "3. In the group send <code>/setlog -100…</code> with that id",
      "<code>/setlog off</code> to stop.",
      "",
      "<b>Ids</b>",
      "/id: this chat's id; reply to someone with /id for their user id",
    ],
  },
];

const byKey = new Map(GUIDE.map((p) => [p.key, p]));

export function guideMenu(): {text: string; markup: {inline_keyboard: {text: string; callback_data: string}[][]}} {
  const rows: {text: string; callback_data: string}[][] = [];
  for (let i = 0; i < GUIDE.length; i += 2) rows.push(GUIDE.slice(i, i + 2).map((p) => ({text: p.button, callback_data: `h:${p.key}`})));
  rows.push([{text: "📋 All commands", callback_data: "h:all"}]);
  return {
    text: ["📖 <b>Roadster Bot guide</b>", "", "Buy alerts, raids and group protection in one bot.", "Tap a topic to see how it works 👇"].join("\n"),
    markup: {inline_keyboard: rows},
  };
}

/** One page with Back and Next buttons. Null if the key is unknown. */
export function guidePage(key: string): {text: string; markup: {inline_keyboard: {text: string; callback_data: string}[][]}} | null {
  const p = byKey.get(key);
  if (!p) return null;
  const i = GUIDE.indexOf(p);
  const nav = [{text: "🔙 Menu", callback_data: "h:menu"}];
  if (i < GUIDE.length - 1) nav.push({text: `${GUIDE[i + 1].button} ›`, callback_data: `h:${GUIDE[i + 1].key}`});
  return {text: `<b>${p.title}</b>\n\n${p.lines.join("\n")}`, markup: {inline_keyboard: [nav]}};
}
