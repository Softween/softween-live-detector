import { TURKEY_CHECK_TIMEOUT_MS } from 'shared';
import type { Env } from '../env';
import { isOnline } from './ping.service';

interface TurkeySiteRow {
  id: string;
  name: string;
  url: string;
}

export interface TurkeyPingResult {
  siteId: string;
  /** 'unknown': we were turned away or not answered, which says nothing about the site. */
  status: 'up' | 'down' | 'unknown';
  statusCode: number | null;
  responseTime: number | null;
  error: string | null;
}

/**
 * What one answer says. These sites do not know us, and many turn a checker in a data centre away: with 4xx, with 503, or
 * with the 52x of Cloudflare. Only an error of the site itself, or silence, can mean that it is down.
 */
function read(statusCode: number | null): TurkeyPingResult['status'] {
  if (statusCode === null) return 'down';
  if (statusCode < 400) return 'up';
  return statusCode >= 500 && statusCode < 520 && statusCode !== 503 ? 'down' : 'unknown';
}

/** A failure counts when the check before it failed too, and only for a site that has answered us this week. */
async function isConfirmed(env: Env, siteId: string): Promise<boolean> {
  const history = await env.DB.prepare(
    `SELECT (SELECT status_code FROM turkey_checks WHERE site_id = ?1 ORDER BY checked_at DESC LIMIT 1) AS last_code,
            EXISTS (SELECT 1 FROM turkey_checks WHERE site_id = ?1 AND status = 'up' AND checked_at > datetime('now', '-7 days')) AS answers`,
  ).bind(siteId).first<{ last_code: number | null; answers: number }>();
  return history?.answers === 1 && read(history.last_code) === 'down';
}

export async function pingTurkeySite(site: TurkeySiteRow, env: Env): Promise<TurkeyPingResult> {
  const start = Date.now();
  let statusCode: number | null = null;
  let error: string | null = null;
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), TURKEY_CHECK_TIMEOUT_MS);

    const response = await fetch(site.url, {
      method: 'GET',
      signal: controller.signal,
      redirect: 'follow',
      headers: {
        'User-Agent': 'LiveDetector/1.0 (+https://livedetector.softween.com)',
      },
    });

    clearTimeout(timeout);
    statusCode = response.status;
    if (read(statusCode) !== 'up') error = `HTTP ${statusCode}`;
  } catch (err: unknown) {
    error = err instanceof Error ? err.message : 'Connection failed';
  }
  const responseTime = Date.now() - start;

  let status = read(statusCode);
  if (status === 'down' && !((await isConfirmed(env, site.id)) && (await isOnline()))) status = 'unknown';
  return { siteId: site.id, status, statusCode, responseTime, error };
}
