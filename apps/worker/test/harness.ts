// The real routes on an in-memory D1 with the real migrations; the mail binding is a stub that records each mail.
import { readFileSync, readdirSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { getCurrentScope } from '@sentry/cloudflare';
import { Hono } from 'hono';
import type { Env } from '../src/env.ts';

// The sources import each other without a file extension, which Node does not resolve by itself. Sockets exist only on
// Cloudflare: a test says with globalThis.openSocket what a port answers.
const SOCKETS = 'data:text/javascript,export const connect = (address) => globalThis.openSocket(address);';
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'cloudflare:sockets') return { url: SOCKETS, format: 'module', shortCircuit: true };
    const ownSource = /^\.{1,2}\//.test(specifier) && !specifier.endsWith('.ts') && !context.parentURL?.includes('/node_modules/');
    return next(ownSource ? `${specifier}.ts` : specifier, context);
  },
});

const { authRoutes } = await import('../src/routes/auth.routes.ts');
const { teamRoutes } = await import('../src/routes/team.routes.ts');
const { statusPageRoutes } = await import('../src/routes/status-page.routes.ts');
const { monitorRoutes } = await import('../src/routes/monitors.routes.ts');
const { turkeyRoutes } = await import('../src/routes/turkey.routes.ts');
const { webhookRoutes } = await import('../src/routes/webhook.routes.ts');
const { heartbeatRoutes } = await import('../src/routes/heartbeat.routes.ts');
const { checkRoutes } = await import('../src/routes/checks.routes.ts');
const { signJWT } = await import('../src/lib/jwt.ts');
export const limits = await import('../src/lib/limits.ts');
export const { sendEmail } = await import('../src/lib/resend.ts');
export const { sendSlowResponseNotification, sendStatusNotification } = await import('../src/services/notification.service.ts');
export const { runCleanup } = await import('../src/services/cleanup.service.ts');
export const { handleScheduled } = await import('../src/cron/scheduled.ts');
export const { checkExpiredHeartbeats } = await import('../src/services/heartbeat.service.ts');
export const ping = await import('../src/services/ping.service.ts');

const MIGRATIONS = new URL('../migrations/', import.meta.url);

export interface Mail {
  to: string;
  from: string;
  subject: string;
  html: string;
}

export function setup() {
  const sqlite = new DatabaseSync(':memory:');
  for (const file of readdirSync(MIGRATIONS).sort()) sqlite.exec(readFileSync(new URL(file, MIGRATIONS), 'utf8'));

  let countersDown = false;
  const prepare = (sql: string, values: SQLInputValue[] = []) => {
    if (countersDown && sql.includes('rate_limits')) throw new Error('D1_ERROR: counters unavailable');
    return {
      bind: (...bound: SQLInputValue[]) => prepare(sql, bound),
      first: async () => sqlite.prepare(sql).get(...values) ?? null,
      all: async () => ({ results: sqlite.prepare(sql).all(...values) }),
      run: async () => ({ meta: { changes: Number(sqlite.prepare(sql).run(...values).changes) } }),
    };
  };

  const mails: Mail[] = [];
  let mailError: Error | null = null;

  const kv = new Map<string, string>();
  const env = {
    DB: { prepare, batch: (all: { run: () => Promise<unknown> }[]) => Promise.all(all.map((statement) => statement.run())) },
    KV: {
      get: async (key: string) => kv.get(key) ?? null,
      put: async (key: string, value: string) => void kv.set(key, value),
      delete: async (key: string) => void kv.delete(key),
    },
    JWT_SECRET: 'test-secret',
    ENVIRONMENT: 'production',
    FRONTEND_URL: 'https://livedetector.test',
    MAIL_FROM: 'LiveDetector <sender@test>',
    EMAIL: {
      send: async (mail: Mail) => {
        if (mailError) throw mailError;
        mails.push(mail);
      },
    },
  } as unknown as Env;

  const sentry: string[] = [];
  getCurrentScope().setClient({
    captureException: (err: Error) => void sentry.push(err.message),
    captureMessage: (message: string) => void sentry.push(message),
  } as unknown as Parameters<ReturnType<typeof getCurrentScope>['setClient']>[0]);

  const webhooks: string[] = [];
  let answer: (url: URL) => Response | Promise<Response> = () => Response.json({});
  let online = true;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === 'https://hook.test/') webhooks.push(String(init?.body));
    if (!online) throw new Error('The operation was aborted');
    if (ping.CONTROLS.includes(String(input))) return new Response(null, { status: 204 });
    return answer(new URL(String(input)));
  };

  const app = new Hono<{ Bindings: Env }>()
    .route('/api/auth', authRoutes)
    .route('/api/teams', teamRoutes)
    .route('/api/monitors', monitorRoutes)
    .route('/api/turkey', turkeyRoutes)
    .route('/api/status-page', statusPageRoutes)
    .route('/api/webhooks', webhookRoutes)
    .route('/api/heartbeat', heartbeatRoutes)
    .route('/api/checks', checkRoutes);
  const today = () => Math.floor(Date.now() / 86_400_000);

  return {
    env,
    sqlite,
    mails,
    webhooks,
    sentry,
    /** What the sites of the world answer from now on. */
    sites(say: typeof answer) {
      answer = say;
    },
    /** From now on our own line is cut, or whole again. */
    cutLine(cut = true) {
      online = !cut;
    },
    /** POSTs like a browser and waits for the work behind the answer too. */
    async post(path: string, body: object, { ip = '203.0.113.1', userId = '', method = 'POST' } = {}): Promise<Response> {
      const background: Promise<unknown>[] = [];
      const headers: Record<string, string> = { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip };
      if (userId) headers.Cookie = `auth_token=${await signJWT({ sub: userId, email: `${userId}@site.test` }, env.JWT_SECRET)}`;
      const response = await app.request(path, { method, headers, body: method === 'GET' ? undefined : JSON.stringify(body) }, env, {
        waitUntil: (work: Promise<unknown>) => void background.push(work),
        passThroughOnException() {},
      } as unknown as ExecutionContext);
      await Promise.all(background);
      return response;
    },
    addUser(id: string, verified: boolean, daysOld = 30) {
      sqlite.prepare("INSERT INTO users (id, email, password_hash, password_salt, name, email_verified, created_at) VALUES (?, ?, '', '', ?, ?, datetime('now', ?))")
        .run(id, `${id}@site.test`, id, verified ? 1 : 0, `-${daysOld} days`);
    },
    /** Rows written so far. */
    writes(): number {
      return Number(sqlite.prepare('SELECT total_changes() AS n').get()?.n);
    },
    /** Sets a counter of the current UTC day. */
    setCount(key: string, count: number) {
      sqlite.prepare('INSERT INTO rate_limits (key, count, expires_at) VALUES (?, ?, ?)')
        .run(`${key}:${today()}`, count, (today() + 1) * 86_400);
    },
    count(key: string): number {
      return Number(sqlite.prepare('SELECT count FROM rate_limits WHERE key = ?').get(`${key}:${today()}`)?.count ?? 0);
    },
    breakCounters() {
      countersDown = true;
    },
    /** From now on the mail service throws this code, or takes mails again without one. */
    breakMail(code?: string) {
      mailError = code ? Object.assign(new Error('not sent to somebody@site.test'), { code }) : null;
    },
  };
}
