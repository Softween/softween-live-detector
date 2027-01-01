// Runs on Node's built-in test runner with its TypeScript type stripping: `pnpm --filter worker test`.
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { ping } from './harness.ts';

const { CONTROLS, PROBE_MONITOR_IDS, pingMonitor, probeHeaders } = ping;
const [OWN_MONITOR] = PROBE_MONITOR_IDS;

type Monitor = Parameters<typeof pingMonitor>[0];
type Result = Awaited<ReturnType<typeof pingMonitor>>;

interface Hop {
  url: string;
  method: string | undefined;
  probe: string | null;
  custom: string | null;
  redirect: string | undefined;
}

const realFetch = globalThis.fetch;
/** What the two control addresses answer: 204 while our own line works. */
let control = 204;

// Answers every fetch of a test through `route` and records what each request carried; the controls are left out.
function stubFetch(route: (url: URL) => Response): Hop[] {
  const hops: Hop[] = [];
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    if (CONTROLS.includes(String(input))) return new Response(null, { status: control });
    const headers = new Headers(init?.headers);
    hops.push({
      url: String(input),
      method: init?.method,
      probe: headers.get('x-sre-probe'),
      custom: headers.get('x-custom'),
      redirect: init?.redirect,
    });
    return route(new URL(String(input)));
  };
  return hops;
}

function monitor(url: string, overrides: Partial<Monitor> = {}): Monitor {
  return {
    id: OWN_MONITOR,
    url,
    method: 'GET',
    expected_status: 200,
    timeout_ms: 1000,
    check_keyword: null,
    custom_headers: JSON.stringify({ 'X-Custom': 'kept' }),
    monitor_type: 'http',
    port: null,
    ...overrides,
  };
}

// What Cloudflare's sockets really say (asked on its network on 2027-01-01): the same words for a closed port, for a
// name that does not exist and for every address of Cloudflare itself
const REFUSED = 'proxy request failed, cannot connect to the specified address';

/** From now on a port opens ('open'), stays silent ('silent') or is refused with these words. Returns what was asked. */
function stubSocket(answer: string): string[] {
  const asked: string[] = [];
  Object.assign(globalThis, {
    openSocket: ({ hostname, port }: { hostname: string; port: number }) => {
      asked.push(`${hostname}:${port}`);
      const opened = answer === 'open' ? Promise.resolve({}) : answer === 'silent' ? new Promise(() => {}) : Promise.reject(new Error(answer));
      return { opened, close: async () => {} };
    },
  });
  return asked;
}

const redirect = (location: string, status = 302) =>
  new Response(null, { status, headers: { location } });

const outcome = ({ status, statusCode, error }: Result) => ({ status, statusCode, error });

afterEach(() => {
  globalThis.fetch = realFetch;
  control = 204;
});

describe('probeHeaders', () => {
  it('goes only to partner.glossgo.com and admin.glossgo.com, and only with a secret', () => {
    assert.deepEqual(probeHeaders('https://partner.glossgo.com/', 'test-secret'), { 'X-SRE-Probe': 'test-secret' });
    assert.deepEqual(probeHeaders('https://admin.glossgo.com/users?page=2', 'test-secret'), { 'X-SRE-Probe': 'test-secret' });
    for (const url of [
      'https://preprod.partner.glossgo.com/',
      'https://glossgo.com/',
      'https://partner.glossgo.com.example.com/',
      'https://example.com/?next=https://partner.glossgo.com/',
      'https://bilalsengul.cloudflareaccess.com/',
      'not a url',
    ]) {
      assert.deepEqual(probeHeaders(url, 'test-secret'), {}, url);
    }
    assert.deepEqual(probeHeaders('https://partner.glossgo.com/', undefined), {});
    assert.deepEqual(probeHeaders('https://partner.glossgo.com/', ''), {});
  });
});

describe('pingMonitor probe header', () => {
  it('drops the header when admin redirects to Cloudflare Access', async () => {
    const access = 'https://bilalsengul.cloudflareaccess.com/cdn-cgi/access/login/admin.glossgo.com';
    const hops = stubFetch((url) => (url.hostname === 'admin.glossgo.com' ? redirect(access) : new Response('login')));
    const result = await pingMonitor(monitor('https://admin.glossgo.com/'), 'test-secret');
    assert.deepEqual(hops, [
      { url: 'https://admin.glossgo.com/', method: 'GET', probe: 'test-secret', custom: 'kept', redirect: 'manual' },
      { url: access, method: 'GET', probe: null, custom: 'kept', redirect: 'manual' },
    ]);
    assert.deepEqual(outcome(result), { status: 'up', statusCode: 200, error: null });
  });

  it('keeps the header on a same-host redirect and checks the keyword on the final page', async () => {
    const hops = stubFetch((url) => (url.pathname === '/' ? redirect('/tr', 307) : new Response('glossgo Partner')));
    const result = await pingMonitor(monitor('https://partner.glossgo.com/', { check_keyword: 'Partner' }), 'test-secret');
    assert.deepEqual(hops.map((hop) => [hop.url, hop.probe]), [
      ['https://partner.glossgo.com/', 'test-secret'],
      ['https://partner.glossgo.com/tr', 'test-secret'],
    ]);
    assert.deepEqual(outcome(result), { status: 'up', statusCode: 200, error: null });
  });

  it('continues a POST as a GET after a 303, like fetch', async () => {
    const hops = stubFetch((url) => (url.pathname === '/form' ? redirect('/done', 303) : new Response('ok')));
    await pingMonitor(monitor('https://partner.glossgo.com/form', { method: 'POST' }), 'test-secret');
    assert.deepEqual(hops.map((hop) => hop.method), ['POST', 'GET']);
  });

  it('reports a redirect loop as down after five redirects', async () => {
    const hops = stubFetch(() => redirect('/again'));
    const result = await pingMonitor(monitor('https://partner.glossgo.com/'), 'test-secret');
    assert.equal(hops.length, 12); // six addresses, and the second look that every site without an answer gets
    assert.deepEqual(outcome(result), { status: 'down', statusCode: null, error: 'Too many redirects' });
  });

  it('sends the header on a TCP check of the host too', async () => {
    stubSocket(REFUSED);
    const hops = stubFetch(() => new Response(null));
    const result = await pingMonitor(monitor('https://partner.glossgo.com/', { monitor_type: 'tcp', port: 443 }), 'test-secret');
    assert.deepEqual(hops, [
      { url: 'https://partner.glossgo.com:443/', method: 'HEAD', probe: 'test-secret', custom: 'kept', redirect: 'manual' },
    ]);
    assert.deepEqual(outcome(result), { status: 'up', statusCode: null, error: null });
  });

  it('never gives the header to another user\'s monitor on partner or admin', async () => {
    const hops = stubFetch(() => new Response('ok'));
    await pingMonitor(monitor('https://partner.glossgo.com/claim', { id: 'someone-else' }), 'test-secret');
    await pingMonitor(monitor('https://admin.glossgo.com/', { id: 'someone-else' }), 'test-secret');
    assert.deepEqual(hops.map((h) => h.probe), [null, null]);
  });

  it('leaves other hosts, and a missing secret, on the plain fetch', async () => {
    const hops = stubFetch(() => new Response('ok'));
    await pingMonitor(monitor('https://www.tesla.com/'), 'test-secret');
    await pingMonitor(monitor('https://preprod.partner.glossgo.com/'), 'test-secret');
    await pingMonitor(monitor('https://partner.glossgo.com/'), undefined);
    assert.deepEqual(hops, [
      { url: 'https://www.tesla.com/', method: 'GET', probe: null, custom: 'kept', redirect: 'follow' },
      { url: 'https://preprod.partner.glossgo.com/', method: 'GET', probe: null, custom: 'kept', redirect: 'follow' },
      { url: 'https://partner.glossgo.com/', method: 'GET', probe: null, custom: 'kept', redirect: 'follow' },
    ]);
  });
});

describe('pingMonitor port check', () => {
  const port = (url: string, number: number | null) => monitor(url, { id: 'tcp', monitor_type: 'tcp', port: number });

  it('opens the port, for a host name as for a full address, and asks no website', async () => {
    const asked = stubSocket('open');
    const hops = stubFetch(() => new Response(null, { status: 525 }));
    for (const [url, number] of [['smtp.gmail.com', 587], ['https://smtp.gmail.com/path', 587], ['db.test:5432', null], ['http://db.test', null]] as const) {
      assert.deepEqual(outcome(await pingMonitor(port(url, number))), { status: 'up', statusCode: null, error: null }, url);
    }
    assert.deepEqual(asked, ['smtp.gmail.com:587', 'smtp.gmail.com:587', 'db.test:5432', 'db.test:80']);
    assert.equal(hops.length, 0);
  });

  it('tells a closed port and a missing host from an address of Cloudflare, where only web ports can be judged', async () => {
    for (const [number, answer, status, error] of [
      [443, 530, 'down', 'Host not found'],
      [22, 530, 'down', 'Host not found'],
      [5432, 521, 'down', 'Connection refused'],
      [443, 521, 'down', 'Connection refused'],
      [443, 403, 'up', null],
      [80, 301, 'up', null],
      [443, 525, 'down', 'No answer from the server behind Cloudflare: 525'],
      [22, 200, 'unknown', 'This port cannot be measured from our network'],
      [22, 525, 'unknown', 'This port cannot be measured from our network'],
    ] as const) {
      stubSocket(REFUSED);
      stubFetch(() => new Response(null, { status: answer }));
      assert.deepEqual(outcome(await pingMonitor(port('site.test', number))), { status, statusCode: null, error }, `${number} ${answer}`);
    }
  });

  it('takes a refusal at an IP address as a closed port, a Worker cannot fetch one', async () => {
    stubSocket(REFUSED);
    const hops = stubFetch(() => new Response(null, { status: 403 }));
    assert.deepEqual(outcome(await pingMonitor(port('192.0.2.7', 22))), { status: 'down', statusCode: null, error: 'Connection refused' });
    assert.equal(hops.length, 0);
  });

  it('never calls port 25 down, no Worker may open it', async () => {
    stubSocket('Connections to port 25 are prohibited');
    for (const [host, answer] of [['mail.test', 520], ['192.0.2.7', 403]] as const) {
      stubFetch(() => new Response(null, { status: answer }));
      assert.equal((await pingMonitor(port(host, 25))).status, 'unknown', host);
    }
  });

  it('calls a silent port down after a second look', async () => {
    const asked = stubSocket('silent');
    const result = await pingMonitor({ ...port('site.test', 81), timeout_ms: 5 });
    assert.deepEqual(outcome(result), { status: 'down', statusCode: null, error: 'Connection timed out' });
    assert.equal(asked.length, 2);
  });
});

describe('pingMonitor second look', () => {
  const look = async (...answers: (number | null)[]) => {
    const hops = stubFetch(() => {
      const status = answers.shift();
      if (status === null) throw new Error('The operation was aborted');
      return new Response(null, { status });
    });
    const result = await pingMonitor(monitor('https://site.test/', { id: 'site' }));
    return [result.status, result.statusCode, hops.length];
  };

  it('keeps one lost request of ours from being an outage', async () => {
    assert.deepEqual(await look(null, 200), ['up', 200, 2]);
    assert.deepEqual(await look(522, 200), ['up', 200, 2]);
  });

  it('believes silence the second time, and an answer of the site at once', async () => {
    assert.deepEqual(await look(null, null), ['down', null, 2]);
    assert.deepEqual(await look(500), ['down', 500, 1]);
  });

  it('measures nothing while nobody answers us', async () => {
    control = 522;
    assert.deepEqual(await look(null, null), ['unknown', null, 2]);
    assert.deepEqual(await look(522, 522), ['unknown', null, 2]);
    assert.deepEqual(await look(null, 500), ['down', 500, 2]);
  });
});
