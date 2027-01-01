import { connect } from 'cloudflare:sockets';
import { parseAddress } from 'shared';

export interface PingResult {
  id: string;
  monitorId: string;
  /** 'unknown': we cannot look there from here, now or ever, which says nothing about the site. */
  status: 'up' | 'down' | 'unknown';
  statusCode: number | null;
  responseTime: number | null;
  error: string | null;
}

type Look = Omit<PingResult, 'id' | 'monitorId'>;

export interface MonitorRow {
  id: string;
  url: string;
  method: string;
  expected_status: number;
  timeout_ms: number;
  check_keyword: string | null;
  custom_headers: string | null;
  monitor_type: string;
  port: number | null;
}

interface CheckerInit {
  method: string;
  signal: AbortSignal;
  headers: Record<string, string>;
  redirect?: string;
}

// glossgo's WAF lets the checker past bot protection on partner and admin only when this header
// carries the shared secret (Worker secret SRE_PROBE_HEADER_SECRET). It goes to exactly these hosts,
// decided per redirect hop, so it never follows a redirect elsewhere (admin redirects to Cloudflare Access).
const PROBE_HEADER = 'X-SRE-Probe';
const PROBE_HEADER_HOSTS: ReadonlySet<string> = new Set(['partner.glossgo.com', 'admin.glossgo.com']);
const MAX_REDIRECTS = 5;
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

function isProbeHost(url: string): boolean {
  try {
    return PROBE_HEADER_HOSTS.has(new URL(url).hostname);
  } catch {
    return false;
  }
}

export function probeHeaders(url: string, secret: string | undefined): Record<string, string> {
  return secret && isProbeHost(url) ? { [PROBE_HEADER]: secret } : {};
}

// Every other host keeps the plain fetch. With the probe header, redirects are followed by hand so the
// header is decided again from each hop's own URL.
async function checkerFetch(url: string, init: CheckerInit, probeSecret: string | undefined): Promise<Response> {
  if (!probeSecret || !isProbeHost(url)) return fetch(url, init);
  let current = url;
  let method = init.method;
  for (let hop = 0; ; hop++) {
    const response = await fetch(current, {
      ...init,
      method,
      headers: { ...init.headers, ...probeHeaders(current, probeSecret) },
      redirect: 'manual',
    });
    const location = response.headers.get('location');
    if (!REDIRECT_STATUSES.has(response.status) || location === null) return response;
    if (hop === MAX_REDIRECTS) throw new Error('Too many redirects');
    response.body?.cancel().catch(() => {});
    // Same rule as fetch's own redirect handling: a 303, or a 301/302 after a POST, continues as a GET.
    const toGet =
      (response.status === 303 && method !== 'HEAD') ||
      ((response.status === 301 || response.status === 302) && method === 'POST');
    if (toGet) method = 'GET';
    current = new URL(location, current).toString();
  }
}

// livedetector is a public platform: a user's monitor on partner or admin must not carry the secret, or it
// would skip glossgo.com's bot, anti-scraper and anti-farm rules. Only glossgo's own partner monitor gets it.
export const PROBE_MONITOR_IDS: ReadonlySet<string> = new Set(['cc47cfbe-daa9-471e-a36e-2a0be1b3dcc9']);

// Two addresses made for the question "am I online", neither of them on Cloudflare's network
export const CONTROLS = ['https://www.gstatic.com/generate_204', 'https://captive.apple.com/hotspot-detect.html'];

/** Whether this measuring point reaches anything at all. Without that, silence says nothing about a site. */
export async function isOnline(): Promise<boolean> {
  return Promise.any(CONTROLS.map(async (url) => {
    const { status } = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(5000) });
    if (status >= 520) throw new Error(`No answer: ${status}`);
    return true;
  })).catch(() => false);
}

/** No answer of the site itself: silence, or the 52x and 530 with which Cloudflare, who carries our requests, reports it. */
const isSilent = (seen: Look) => seen.status === 'down' && (seen.statusCode === null || seen.statusCode >= 520);

export async function pingMonitor(monitor: MonitorRow, probeSecret?: string): Promise<PingResult> {
  const secret = PROBE_MONITOR_IDS.has(monitor.id) ? probeSecret : undefined;
  const look = () => (monitor.monitor_type === 'tcp' ? lookAtPort(monitor, secret) : lookAtSite(monitor, secret));
  let seen = await look();
  // Silence can be our own line, so it makes a site down only when a second look ends the same way while others answer us
  if (isSilent(seen)) seen = await look();
  if (isSilent(seen) && !(await isOnline())) seen = { status: 'unknown', statusCode: null, responseTime: null, error: 'Our own connection failed' };
  return { id: crypto.randomUUID(), monitorId: monitor.id, ...seen };
}

function requestHeaders(monitor: MonitorRow): Record<string, string> {
  let extraHeaders: Record<string, string> = {};
  if (monitor.custom_headers) {
    try { extraHeaders = JSON.parse(monitor.custom_headers); } catch {}
  }
  return { 'User-Agent': 'SoftweenLiveChecker/1.0', ...extraHeaders };
}

const down = (error: string): Look => ({ status: 'down', statusCode: null, responseTime: null, error });

async function openPort(hostname: string, port: number, timeoutMs: number): Promise<void> {
  const socket = connect({ hostname, port });
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      socket.opened,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Connection timed out')), timeoutMs); }),
    ]);
  } finally {
    clearTimeout(timer);
    socket.close().catch(() => {});
  }
}

async function lookAtPort(monitor: MonitorRow, secret: string | undefined): Promise<Look> {
  const address = parseAddress(monitor.url);
  if (!address) return down('Invalid address');
  const { hostname } = address;
  const port = monitor.port ?? (Number(address.port) || (address.protocol === 'http:' ? 80 : 443));
  const timeoutMs = monitor.timeout_ms || 10000;
  const startTime = Date.now();
  const up = (): Look => ({ status: 'up', statusCode: null, responseTime: Date.now() - startTime, error: null });

  let refusal: string;
  try {
    await openPort(hostname, port, timeoutMs);
    return up();
  } catch (err: unknown) {
    refusal = err instanceof Error ? err.message : 'TCP connection failed';
  }
  // Cloudflare lets no Worker open a socket to Cloudflare's own addresses, and says so in the words of a closed port;
  // port 25 it never opens. A fetch to the same port tells these apart, only an IP address cannot be fetched.
  const prohibited = refusal.includes('prohibited');
  if (!prohibited && !refusal.includes('cannot connect to the specified address')) return down(refusal);
  if (!prohibited && /^[\d.]+$/.test(hostname)) return down('Connection refused');

  const answer = await checkerFetch(`${port === 80 ? 'http' : 'https'}://${hostname}:${port}/`, {
    method: 'HEAD',
    signal: AbortSignal.timeout(timeoutMs),
    headers: requestHeaders(monitor),
    redirect: 'manual',
  }, secret).then((response) => response.status, () => 524);
  if (answer === 530) return down('Host not found');
  if (answer >= 521 && answer <= 523) return down('Connection refused');
  // The site is behind Cloudflare. Its web ports can be judged by the answer; for every other port Cloudflare ignores
  // the number and answers for the website.
  if (port === 80 || port === 443) return answer < 520 ? up() : down(`No answer from the server behind Cloudflare: ${answer}`);
  return { status: 'unknown', statusCode: null, responseTime: null, error: 'This port cannot be measured from our network' };
}

async function lookAtSite(monitor: MonitorRow, secret: string | undefined): Promise<Look> {
  const startTime = Date.now();

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), monitor.timeout_ms || 10000);

    const response = await checkerFetch(monitor.url, {
      method: monitor.method || 'GET',
      signal: controller.signal,
      headers: requestHeaders(monitor),
      redirect: 'follow',
    }, secret);

    clearTimeout(timeoutId);
    const responseTime = Date.now() - startTime;
    const statusMatch = response.status === (monitor.expected_status || 200);

    // Keyword check: if keyword is set and method is GET, read body and check
    let keywordMatch = true;
    if (monitor.check_keyword && monitor.method !== 'HEAD' && statusMatch) {
      try {
        const body = await response.text();
        keywordMatch = body.includes(monitor.check_keyword);
      } catch {
        keywordMatch = false;
      }
    }

    let errorMsg: string | null = null;
    if (!statusMatch) {
      errorMsg = `Unexpected status: ${response.status}`;
    } else if (!keywordMatch) {
      errorMsg = `Keyword not found: "${monitor.check_keyword}"`;
    }

    return { status: errorMsg === null ? 'up' : 'down', statusCode: response.status, responseTime, error: errorMsg };
  } catch (err: unknown) {
    return down(err instanceof Error ? err.message : 'Connection failed');
  }
}
