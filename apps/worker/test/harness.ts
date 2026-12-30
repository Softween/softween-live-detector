// The real routes on an in-memory D1 with the real migrations; Gmail is a fetch stub that records each mail.
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { getCurrentScope } from '@sentry/cloudflare';
import { Hono } from 'hono';
import type { Env } from '../src/env.ts';

// The sources import each other without a file extension, which Node does not resolve by itself
registerHooks({
  resolve(specifier, context, next) {
    const ownSource = /^\.{1,2}\//.test(specifier) && !specifier.endsWith('.ts') && !context.parentURL?.includes('/node_modules/');
    return next(ownSource ? `${specifier}.ts` : specifier, context);
  },
});

const { authRoutes } = await import('../src/routes/auth.routes.ts');
const { teamRoutes } = await import('../src/routes/team.routes.ts');
const { statusPageRoutes } = await import('../src/routes/status-page.routes.ts');
const { signJWT } = await import('../src/lib/jwt.ts');
export const limits = await import('../src/lib/limits.ts');
export const { sendEmail } = await import('../src/lib/resend.ts');
export const { sendStatusNotification } = await import('../src/services/notification.service.ts');
export const { runCleanup } = await import('../src/services/cleanup.service.ts');

const MIGRATIONS = new URL('../migrations/', import.meta.url);
const GMAIL_PRIVATE_KEY = generateKeyPairSync('rsa', { modulusLength: 3072 })
  .privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

export interface Mail {
  to: string;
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
    GMAIL_CLIENT_EMAIL: 'service@test',
    GMAIL_PRIVATE_KEY,
    GMAIL_SENDER_EMAIL: 'sender@test',
  } as unknown as Env;

  const sentry: string[] = [];
  getCurrentScope().setClient({
    captureException: (err: Error) => void sentry.push(err.message),
    captureMessage: (message: string) => void sentry.push(message),
  } as unknown as Parameters<ReturnType<typeof getCurrentScope>['setClient']>[0]);

  const mails: Mail[] = [];
  const webhooks: string[] = [];
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('https://gmail.googleapis.com/')) {
      const raw = Buffer.from(JSON.parse(String(init?.body)).raw, 'base64url').toString();
      const decode = (pattern: RegExp) => Buffer.from(pattern.exec(raw)![1], 'base64').toString();
      mails.push({
        to: /^To: (.*)$/m.exec(raw)![1].trim(),
        subject: decode(/^Subject: =\?UTF-8\?B\?(.*)\?=/m),
        html: decode(/base64\r\n\r\n([^\r]+)/),
      });
    } else if (url === 'https://hook.test/') {
      webhooks.push(String(init?.body));
    }
    return Response.json({ access_token: 'token', id: 'mail' });
  };

  const app = new Hono<{ Bindings: Env }>()
    .route('/api/auth', authRoutes)
    .route('/api/teams', teamRoutes)
    .route('/api/status-page', statusPageRoutes);
  const today = () => Math.floor(Date.now() / 86_400_000);

  return {
    env,
    sqlite,
    mails,
    webhooks,
    sentry,
    /** POSTs like a browser and waits for the work behind the answer too. */
    async post(path: string, body: object, { ip = '203.0.113.1', userId = '' } = {}): Promise<Response> {
      const background: Promise<unknown>[] = [];
      const headers: Record<string, string> = { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip };
      if (userId) headers.Cookie = `auth_token=${await signJWT({ sub: userId, email: `${userId}@site.test` }, env.JWT_SECRET)}`;
      const response = await app.request(path, { method: 'POST', headers, body: JSON.stringify(body) }, env, {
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
  };
}
