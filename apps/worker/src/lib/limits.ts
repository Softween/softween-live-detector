import type { Context } from 'hono';
import { captureException } from './sentry';

export const DAY_SECONDS = 86_400;
export const HOUR_SECONDS = 3_600;

export type MailKind = 'verify' | 'reset' | 'reset_new' | 'invite' | 'alert' | 'alert_new';

interface MailLimit {
  total: number;
  /** For the address as it is written, in lower case. */
  perAddress?: number;
  /** For everything that lands in one inbox, aliases together. */
  perMailbox?: number;
}

/**
 * Mails per UTC day. All kinds leave through Cloudflare Email Service, whose 5,000 mails a day belong to the whole
 * account: glossgo's sign-in codes and getfund's mails need them too. Two of our days can fall into one of those, so
 * twice the sum (900) stays within 2,000. A kind has its own counter: a flood of one never silences another. `_new`
 * counts the accounts that are not ESTABLISHED.
 */
export const MAIL_LIMITS: Record<MailKind, MailLimit> = {
  // 9 accounts exist in all. An alias of somebody must not use up the 3 of the plain address
  verify: { total: 200, perAddress: 3, perMailbox: 10 },
  // per account see RESETS_PER_HOUR
  reset: { total: 100 },
  reset_new: { total: 50 },
  invite: { total: 100, perMailbox: 3 },
  // 25 monitors that go down and up twice are 100 mails; one flapping account must not take the whole total
  alert: { total: 350, perMailbox: 100 },
  // one mail for each of the 25 monitors
  alert_new: { total: 100, perMailbox: 25 },
};

/** SQL on `users u`: verified and a week old. New accounts cost nothing to make, so their mails count apart. */
export const ESTABLISHED = "(u.email_verified = 1 AND u.created_at <= datetime('now', '-7 days'))";

/**
 * Reset mails for one account. By the hour, because anyone can ask for a named person: a link lives one hour, so
 * whoever used the 2 up has put a working one into that person's inbox.
 */
export const RESETS_PER_HOUR = 2;
/** Invite mails one team may send in a day. */
export const INVITES_PER_TEAM = 10;

interface Take {
  allowed: boolean;
  /** The store gave no answer, which refuses too. */
  storeFailed: boolean;
  /** Seconds until the window ends. */
  retryAfter: number;
}

/**
 * Counts one hit for `key` in the current fixed window, in one atomic statement. A full counter is not written to, so
 * a flood costs no D1 writes. A store that fails refuses.
 */
export async function take(db: D1Database, key: string, max: number, windowSeconds = DAY_SECONDS): Promise<Take> {
  const now = Math.floor(Date.now() / 1000);
  const window = Math.floor(now / windowSeconds);
  const expiresAt = (window + 1) * windowSeconds;
  const retryAfter = expiresAt - now;
  try {
    const row = await db.prepare(
      `INSERT INTO rate_limits (key, count, expires_at) VALUES (?, 1, ?)
       ON CONFLICT (key) DO UPDATE SET count = count + 1 WHERE count < ?
       RETURNING count`,
    ).bind(`${key}:${window}`, expiresAt, max).first();
    return { allowed: row !== null, storeFailed: false, retryAfter };
  } catch (err) {
    reportStoreFailure(err);
    return { allowed: false, storeFailed: true, retryAfter };
  }
}

// In memory, as the store is what failed: once a day for each running instance of the Worker
let reportedDay = 0;

function reportStoreFailure(err: unknown): void {
  console.error('Counter store failed:', err);
  const day = Math.floor(Date.now() / 1000 / DAY_SECONDS);
  if (day === reportedDay) return;
  reportedDay = day;
  captureException(new Error('[alert] Counter store failed: every mail is refused, monitor alerts too', { cause: err }));
}

/** One caller, one key: an IPv4 address, or the /64 that one IPv6 subscriber holds. */
export function networkOf(ip: string): string {
  if (!ip.includes(':')) return ip;
  const [head, tail] = ip.toLowerCase().split('::').map((half) => half.split(':').filter(Boolean));
  const groups = tail ? [...head, ...Array<string>(8 - head.length - tail.length).fill('0'), ...tail] : head;
  return `${groups.slice(0, 4).join(':')}::/64`;
}

/** One mailbox, one key: upper case, +tags and the dots of a Gmail name all reach the same person. */
export function mailboxOf(address: string): string {
  const [local, domain] = address.toLowerCase().split('@');
  const name = local.split('+')[0];
  return domain === 'gmail.com' || domain === 'googlemail.com'
    ? `${name.replaceAll('.', '')}@gmail.com`
    : `${name}@${domain}`;
}

export function tooMany(c: Context, retryAfter: number, error: string, error_en: string) {
  return c.json({ error, error_en }, 429, { 'Retry-After': String(retryAfter) });
}

/** The answer when `sendEmail` refused: its counters open again at midnight UTC. */
export function noMailToday(c: Context) {
  return tooMany(
    c,
    DAY_SECONDS - (Math.floor(Date.now() / 1000) % DAY_SECONDS),
    'Bugün daha fazla email gönderemiyoruz. Lütfen yarın tekrar deneyin.',
    'We cannot send more emails today. Please try again tomorrow.',
  );
}

/** The answer when `sendEmail` failed: a bad address looks the same here as a service that is down. */
export function mailFailed(c: Context) {
  return c.json({
    error: 'Email gönderilemedi. Adresi kontrol edin ya da daha sonra tekrar deneyin.',
    error_en: 'The email could not be sent. Check the address or try again later.',
  }, 502);
}
