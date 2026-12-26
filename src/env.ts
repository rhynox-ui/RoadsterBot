export interface Env {
  DB: D1Database;
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_WEBHOOK_SECRET: string;
  CORE_RPC_URL?: string;
  CURVE: string;
  START_BLOCK: string;
  MEMEKO_SITE: string;
  PUBLIC_URL?: string;
  /** Optional CoinGecko key: logos and 24h numbers for tokens that are not from memeko. */
  COINGECKO_API?: string;
  /** Turns trading on: any long random text (32+ characters). It must never change once people have wallets. */
  WALLET_SECRET?: string;
  /** Bot fee on trades in hundredths of a percent (100 = 1%, the default; 0 = off; at most 500). */
  TRADE_FEE_BPS?: string;
}
