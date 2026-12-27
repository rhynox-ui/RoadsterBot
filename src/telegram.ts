// Small Telegram Bot API client.
export interface TgResult<T = unknown> {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
  parameters?: {retry_after?: number};
}

export type Fetch = typeof fetch;

export class Telegram {
  // Cloudflare Workers reject `fetch` called as a method of another object ("Illegal invocation"),
  // so the default calls the global fetch directly.
  constructor(private token: string, private f: Fetch = (input, init) => fetch(input, init)) {}

  /** Told about every message the bot posts, so a running raid knows something is below its card (raid.ts). */
  onSent?: (chatId: string, messageId: number) => Promise<unknown>;

  async call<T = unknown>(method: string, body: Record<string, unknown> | FormData): Promise<TgResult<T>> {
    for (let attempt = 0; attempt < 2; attempt++) {
      let res: TgResult<T>;
      try {
        const r = await this.f(`https://api.telegram.org/bot${this.token}/${method}`, {
          method: "POST",
          ...(body instanceof FormData ? {body} : {headers: {"content-type": "application/json"}, body: JSON.stringify(body)}),
        });
        res = (await r.json()) as TgResult<T>;
      } catch (e) {
        return {ok: false, description: String((e as Error)?.message ?? e)};
      }
      // Flood limit: wait once if it's short, otherwise give up on this message.
      const wait = res.parameters?.retry_after ?? 0;
      if (!res.ok && res.error_code === 429 && wait > 0 && wait <= 5 && attempt === 0) {
        await new Promise((r) => setTimeout(r, wait * 1000));
        continue;
      }
      const id = method.startsWith("send") && res.ok ? (res.result as {message_id?: number} | undefined)?.message_id : undefined;
      if (id && this.onSent) await this.onSent(String(body instanceof FormData ? body.get("chat_id") : body.chat_id), id).catch(() => undefined);
      return res;
    }
    return {ok: false, description: "retry failed"};
  }

  send(chatId: string, text: string, extra: Record<string, unknown> = {}) {
    return this.call("sendMessage", {chat_id: chatId, text, parse_mode: "HTML", link_preview_options: {is_disabled: true}, ...extra});
  }

  /** Sends a ready multipart form; `params` go beside it. */
  async upload(method: string, params: Record<string, string | number>, form: ArrayBuffer, boundary: string): Promise<TgResult> {
    try {
      const q = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]));
      const r = await this.f(`https://api.telegram.org/bot${this.token}/${method}?${q}`, {method: "POST", headers: {"content-type": `multipart/form-data; boundary=${boundary}`}, body: form});
      return (await r.json()) as TgResult;
    } catch (e) {
      return {ok: false, description: String((e as Error)?.message ?? e).replaceAll(this.token, "")};
    }
  }

  /** Sends with the chat's GIF/video/photo when set; falls back to text if the media fails. */
  async sendAlert(chatId: string, text: string, markup: unknown, media?: {type: string | null; id: string | null}) {
    if (media?.type && media.id) {
      const method = media.type === "photo" ? "sendPhoto" : media.type === "video" ? "sendVideo" : "sendAnimation";
      const field = media.type === "photo" ? "photo" : media.type === "video" ? "video" : "animation";
      const r = await this.call(method, {chat_id: chatId, [field]: media.id, caption: text, parse_mode: "HTML", reply_markup: markup});
      if (r.ok || r.error_code === 403 || r.error_code === 429) return r;
    }
    return this.send(chatId, text, {reply_markup: markup});
  }
}

/**
 * The token Telegram sends back with every update. Telegram only allows A-Z a-z 0-9 _ -,
 * so we send a SHA-256 of the secret (hex), which works whatever characters the secret has.
 */
export async function webhookToken(secret: string): Promise<string> {
  const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
