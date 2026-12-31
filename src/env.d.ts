// Secrets and optional settings. They live in Cloudflare, so `wrangler types` cannot see them.
interface __BaseEnv_Env {
  OAUTH_KV: KVNamespace;
  INTERVALS_API_KEY: string;
  INTERVALS_ATHLETE_ID: string;
  MCP_PASSWORD: string;
  GARMIN_API_KEY?: string;
  /** IANA time zone used to work out "today". Defaults to Europe/London. */
  TIMEZONE?: string;
}
