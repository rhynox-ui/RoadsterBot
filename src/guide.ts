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
      "<b>2. Add your token</b>",
      "Send /add in the group and tap <b>➡️ Add Token</b>, or send <code>/add 0x…</code> with the token address.",
      "",
      "<b>3. Check it</b>",
      "Send /test to see a sample alert. Every real buy now posts by itself.",
      "",
      "💡 In a channel the bot must be admin, so it can post. Only admins can change settings.",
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
    key: "replies",
    button: "💬 Replies",
    title: "💬 Replies: /website, /ca, /x …",
    lines: [
      "Anyone in the group can ask, and the bot answers. Send the command, or just the word.",
      "",
      "<b>Ready by themselves</b>",
      "/ca: the token address",
      "/buy: where to buy",
      "/chart: the chart",
      "Your alert buttons too: a button called Website answers to /website.",
      "",
      "/leaderboard: top drivers in the Roadster game, free mode and tournaments",
      "",
      "<b>Add your own</b> (admins)",
      "<code>/filter website https://roadsterx.site</code>",
      "<code>/filter rules Be kind. No spam.</code>",
      "Or reply to any message with <code>/filter rules</code> to save its text.",
      "",
      "/filters: see them all",
      "<code>/stopfilter website</code>: remove one",
      "",
      "💡 The bot must be admin to answer to a plain word. Commands always work.",
    ],
  },
];

const byKey = new Map(GUIDE.map((p) => [p.key, p]));

export function guideMenu(): {text: string; markup: {inline_keyboard: {text: string; callback_data: string}[][]}} {
  const rows: {text: string; callback_data: string}[][] = [];
  for (let i = 0; i < GUIDE.length; i += 2) rows.push(GUIDE.slice(i, i + 2).map((p) => ({text: p.button, callback_data: `h:${p.key}`})));
  rows.push([{text: "📋 All commands", callback_data: "h:all"}]);
  return {
    text: ["📖 <b>Roadster Bot guide</b>", "", "Buy alerts for every token on Core.", "Tap a topic to see how it works 👇"].join("\n"),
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
