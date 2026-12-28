// Roadster Buy Bot: Telegram buy alerts for Core tokens (memeko curve + DEX pools).
import {handleUpdate} from "./bot";
import {publicClient} from "./chain";
import {setMeta} from "./db";
import type {Env} from "./env";
import {watchSends} from "./raid";
import {ensureSchema} from "./schema";
import {ensureWebhook, runScan} from "./scan";
import {Telegram, webhookToken} from "./telegram";
import {fleetCron} from "./trade";

/** Constant-time compare for the webhook secret. */
export function sameSecret(a: string | null, b: string | undefined): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let x = 0;
  for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return x === 0;
}

const deps = (env: Env) => ({env, db: env.DB, tg: watchSends(env.DB, new Telegram(env.TELEGRAM_BOT_TOKEN)), client: publicClient(env.CORE_RPC_URL)});

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    await ensureSchema(env.DB);
    if (url.pathname === "/telegram" && req.method === "POST") {
      if (!env.TELEGRAM_WEBHOOK_SECRET || !sameSecret(req.headers.get("x-telegram-bot-api-secret-token"), await webhookToken(env.TELEGRAM_WEBHOOK_SECRET))) {
        return new Response("forbidden", {status: 403});
      }
      const update = await req.json().catch(() => null);
      if (update) {
        // Answer Telegram at once; do the work in the background.
        ctx.waitUntil(handleUpdate(deps(env), update).catch((e) => console.log("update", String((e as Error)?.stack ?? e))));
      }
      return new Response("ok");
    }
    if (url.pathname === "/setup") {
      // Points the Telegram webhook at this Worker. Safe to open again.
      if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET) return new Response("Set TELEGRAM_BOT_TOKEN and TELEGRAM_WEBHOOK_SECRET first.", {status: 500});
      const d = deps(env);
      await env.DB.prepare("DELETE FROM meta WHERE key = 'webhook'").run();
      const ok = await ensureWebhook(env, env.DB, d.tg, url.origin);
      if (ok) await setMeta(env.DB, "public_url", url.origin);
      return new Response(ok ? "Buy bot connected to Telegram ✅" : "Telegram refused the webhook. Check the bot token.", {status: ok ? 200 : 500, headers: {"content-type": "text/plain; charset=utf-8"}});
    }
    return new Response("Roadster Buy Bot is running.", {headers: {"content-type": "text/plain; charset=utf-8"}});
  },

  async scheduled(_e: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(ensureSchema(env.DB).then(() => runScan(deps(env))));
    // Orders in many wallets that a tap couldn't finish in time go on here, apart from the buy alerts.
    ctx.waitUntil(ensureSchema(env.DB).then(() => fleetCron(deps(env), 45_000)).catch((e) => console.log("fleet cron", String((e as Error)?.message ?? e).slice(0, 200))));
  },
} satisfies ExportedHandler<Env>;
