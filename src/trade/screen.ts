// Showing a trading screen: changes the message with the button, or sends a new one.
import {coreUsd} from "../market";
import type {Telegram} from "../telegram";
import type {TradeDeps} from "./engine";
import type * as ui from "./ui";

export type Deps = TradeDeps & {tg: Telegram};
/* eslint-disable @typescript-eslint/no-explicit-any */

export const edit = (d: Deps, chat: string, id: number, text: string, markup?: unknown) =>
  d.tg.call("editMessageText", {chat_id: chat, message_id: id, text, parse_mode: "HTML", link_preview_options: {is_disabled: true}, ...(markup ? {reply_markup: markup} : {})});

/** Changes the message with the button; a card with a picture is replaced. */
export async function show(d: Deps, chat: string, on: any, text: string, markup: ui.Markup) {
  if (on?.message_id && !on.photo) {
    const r = await edit(d, chat, on.message_id, text, markup);
    if (r.ok || /not modified/i.test(r.description ?? "")) return;
  }
  if (on?.message_id && on.photo) await d.tg.call("deleteMessage", {chat_id: chat, message_id: on.message_id});
  await d.tg.send(chat, text, {reply_markup: markup});
}

export const usdNow = (d: Deps) => coreUsd(d.db, d.client).catch(() => null);
