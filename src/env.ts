export interface Env {
  DB: D1Database;
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_WEBHOOK_SECRET: string;
  CORE_RPC_URL?: string;
  CURVE: string;
  START_BLOCK: string;
  MEMEKO_SITE: string;
  PUBLIC_URL?: string;
}
