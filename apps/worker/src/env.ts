export interface Env {
  DB: D1Database;
  KV: KVNamespace;
  AI: Ai;
  EMAIL: SendEmail;
  /** Sender of every mail, `Name <address>`. wrangler.jsonc allows this address only. */
  MAIL_FROM: string;
  JWT_SECRET: string;
  ENVIRONMENT: string;
  FRONTEND_URL: string;
  SERPAPI_KEY?: string;
  /** Sentry ingest DSN, leave unset to disable error reporting. */
  SENTRY_DSN?: string;
  SENTRY_RELEASE?: string;
  /** X-SRE-Probe value for checks on partner/admin.glossgo.com (glossgo WAF), leave unset to send no header. */
  SRE_PROBE_HEADER_SECRET?: string;
}
