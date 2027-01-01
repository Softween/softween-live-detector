// The schedule, the manual ping and the sample monitor against the real tables: what is an outage, and what is not.
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { handleScheduled, setup } from './harness.ts';

let t: ReturnType<typeof setup>;

beforeEach(() => {
  t = setup();
  t.addUser('jane', true);
});

const run = () => handleScheduled({} as ScheduledController, t.env);
const up = () => new Response('ok');
const silent = (): Response => { throw new Error('The operation was aborted'); };

/** A monitor of jane that was last checked `minutesAgo`; never checked without it. */
function addMonitor(id: string, { interval = 300, minutesAgo, status = 'unknown' }: { interval?: number; minutesAgo?: number; status?: string } = {}) {
  t.sqlite.prepare(
    `INSERT INTO monitors (id, user_id, name, url, check_interval_seconds, current_status, last_checked_at)
     VALUES (?, 'jane', ?, ?, ?, ?, datetime('now', ?))`,
  ).run(id, id, `https://${id}.test/`, interval, status, minutesAgo === undefined ? null : `-${minutesAgo * 60} seconds`);
}
/** Lets the last check of every monitor be that old. */
const age = (minutes: number) => t.sqlite.prepare("UPDATE monitors SET last_checked_at = datetime('now', ?)").run(`-${minutes * 60} seconds`);
const rows = (sql: string) => t.sqlite.prepare(sql).all().map((row) => Object.values(row));
const checks = () => rows('SELECT monitor_id, status FROM checks ORDER BY monitor_id, rowid');
const incidents = () => rows('SELECT monitor_id, resolved_at IS NULL FROM incidents ORDER BY rowid');
const subjects = () => t.mails.map((mail) => mail.subject);
const ping = (id: string) => t.post(`/api/monitors/${id}/ping`, {}, { userId: 'jane' });

describe('an outage', () => {
  it('opens once at the first check that is down, and closes with one notice each', async () => {
    addMonitor('shop');
    t.sites(silent);
    await run();
    age(5);
    await run();
    assert.deepEqual(incidents(), [['shop', 1]]);
    t.sites(up);
    age(5);
    await run();
    assert.deepEqual(incidents(), [['shop', 0]]);
    assert.deepEqual(subjects(), ['[DOWN] shop erişilemez durumda', '[UP] shop tekrar aktif']);
    assert.deepEqual(checks(), [['shop', 'down'], ['shop', 'down'], ['shop', 'up']]);
  });

  it('is not swallowed by a manual ping', async () => {
    addMonitor('shop', { minutesAgo: 1, status: 'up' });
    t.sites(() => new Response(null, { status: 500 }));
    const answer = await (await ping('shop')).json() as Record<string, unknown>;
    assert.deepEqual([answer.status, answer.status_code, answer.error_message], ['down', 500, 'Unexpected status: 500']);
    assert.deepEqual(incidents(), [['shop', 1]]);
    age(5);
    await run();
    assert.deepEqual(incidents(), [['shop', 1]]);
    t.sites(up);
    await ping('shop');
    assert.deepEqual(incidents(), [['shop', 0]]);
    assert.deepEqual(subjects(), ['[DOWN] shop erişilemez durumda', '[UP] shop tekrar aktif']);
  });

  it('names the clock of its mail', async () => {
    addMonitor('shop');
    t.sites(silent);
    await run();
    assert.match(t.mails[0].html, /\d{1,2} \S+ \d{4} \d\d:\d\d \(Türkiye saati\)/);
  });

  it('is never told while our own line is cut, in the schedule or by hand', async () => {
    addMonitor('shop', { minutesAgo: 5, status: 'up' });
    t.cutLine();
    await run();
    assert.equal((await (await ping('shop')).json() as { status: string }).status, 'unknown');
    assert.deepEqual([checks(), incidents(), t.mails.length], [[], [], 0]);
    t.cutLine(false);
    t.sites(silent);
    age(5);
    await run();
    assert.deepEqual(incidents(), [['shop', 1]]);
  });

  it('does not open for a monitor that is paused or in maintenance, not even by hand', async () => {
    addMonitor('paused', { minutesAgo: 10, status: 'up' });
    addMonitor('maintained', { minutesAgo: 10, status: 'up' });
    t.sqlite.prepare("UPDATE monitors SET is_active = 0 WHERE id = 'paused'").run();
    t.sqlite.prepare("UPDATE monitors SET maintenance_start = ?, maintenance_end = ? WHERE id = 'maintained'")
      .run(new Date(Date.now() - 60_000).toISOString(), new Date(Date.now() + 60_000).toISOString());
    t.sites(silent);
    await run();
    for (const id of ['paused', 'maintained']) assert.equal((await (await ping(id)).json() as { status: string }).status, 'down');
    assert.deepEqual([checks(), incidents(), t.mails.length], [[], [], 0]);
  });
});

describe('the schedule', () => {
  it('honours the interval of a monitor', async () => {
    addMonitor('ten-waits', { interval: 600, minutesAgo: 5 });
    addMonitor('ten-is-due', { interval: 600, minutesAgo: 10 });
    addMonitor('five', { minutesAgo: 5 });
    addMonitor('five-pinged-by-hand', { minutesAgo: 3 });
    addMonitor('never-checked', { interval: 600 });
    t.sites(up);
    await run();
    assert.deepEqual(checks().map(([id]) => id), ['five', 'five-pinged-by-hand', 'never-checked', 'ten-is-due']);
  });

  it('takes the longest unchecked first when more are due than one run holds', async () => {
    for (let i = 10; i < 40; i++) addMonitor(`m${i}`, { minutesAgo: i });
    t.sites(up);
    await run();
    await run();
    assert.equal(checks().length, 30);
    assert.equal(new Set(checks().map(([id]) => id)).size, 30);
  });

  it('keeps at most six requests open at a time', async () => {
    for (let i = 10; i < 30; i++) addMonitor(`m${i}`);
    let open = 0;
    let most = 0;
    t.sites(async () => {
      most = Math.max(most, ++open);
      await new Promise((resolve) => setTimeout(resolve, 2));
      open--;
      return up();
    });
    await run();
    assert.equal(most, 6);
    assert.equal(checks().length, 20);
  });

  it('loses nothing when a monitor is deleted while it is being checked', async () => {
    addMonitor('kept');
    addMonitor('deleted');
    t.sites((url) => {
      if (url.hostname === 'deleted.test') t.sqlite.prepare("DELETE FROM monitors WHERE id = 'deleted'").run();
      return silent();
    });
    t.sqlite.exec('PRAGMA foreign_keys = ON');
    await run();
    assert.deepEqual([checks(), incidents()], [[['kept', 'down']], [['kept', 1]]]);
  });

  it('does its other work when no monitor is due', async () => {
    t.sites(up);
    await run();
    assert.ok(rows('SELECT id FROM turkey_checks').length > 0);
  });
});

describe('a monitor', () => {
  const create = async (body: object) => {
    const response = await t.post('/api/monitors', { name: 'M', ...body }, { userId: 'jane' });
    return [response.status, await response.json() as Record<string, unknown>] as const;
  };

  it('takes a host name for a port, a full address for everything else', async () => {
    const [status, monitor] = await create({ url: 'example.com', monitor_type: 'tcp', port: 443 });
    assert.deepEqual([status, monitor.url, monitor.port], [201, 'example.com', 443]);
    for (const body of [{ url: 'example.com' }, { url: 'not a host', monitor_type: 'tcp', port: 443 }, { url: '', monitor_type: 'tcp', port: 443 }]) {
      assert.deepEqual([...await create(body)].map((x) => (x as { error?: string }).error ?? x), [400, 'Geçerli bir URL girin'], JSON.stringify(body));
    }
    const edit = await t.post(`/api/monitors/${monitor.id}`, { url: 'mail.example.com', monitor_type: 'tcp' }, { userId: 'jane', method: 'PUT' });
    assert.equal(edit.status, 200);
  });

  it('is checked every five minutes at the most', async () => {
    assert.equal((await create({ url: 'https://a.test', check_interval_seconds: 60 }))[1].error, 'En kısa kontrol aralığı 5 dakika');
    assert.equal((await create({ url: 'https://a.test' }))[1].check_interval_seconds, 300);
  });

  it('takes a maintenance window only with its time zone', async () => {
    const [, { id }] = await create({ url: 'https://a.test' });
    const edit = (start: string | null) => t.post(`/api/monitors/${id}`, { maintenance_start: start }, { userId: 'jane', method: 'PUT' });
    assert.equal((await edit('2027-01-01T00:20')).status, 400);
    for (const start of ['2026-12-31T21:20:00.000Z', '2027-01-01T00:20:00+03:00', '', null]) assert.equal((await edit(start)).status, 200, String(start));
  });

  it('has no uptime on its badge before anything was measured', async () => {
    addMonitor('new');
    const badge = async () => (await (await t.post('/api/status-page/badge/new', {}, { method: 'GET' })).text()).match(/<title>uptime: (.+)<\/title>/)?.[1];
    assert.equal(await badge(), 'n/a');
    t.sites(up);
    await run();
    assert.equal(await badge(), '100%');
  });

  it('shows the 30 days of history that are kept', async () => {
    addMonitor('shop');
    for (const days of [1, 29, 45]) {
      t.sqlite.prepare("INSERT INTO checks (id, monitor_id, status, checked_at) VALUES (?, 'shop', 'up', datetime('now', ?))").run(`c${days}`, `-${days} days`);
    }
    t.sqlite.exec(`INSERT INTO status_pages (id, user_id, slug, title, is_public) VALUES ('p', 'jane', 'jane', 'Jane', 1);
      INSERT INTO status_page_monitors (id, status_page_id, monitor_id, sort_order) VALUES ('pm', 'p', 'shop', 0)`);
    const get = async (path: string) => (await t.post(path, {}, { userId: 'jane', method: 'GET' })).json();
    const page = await get('/api/status-page/s/jane') as { groups: { monitors: { daily_uptime: unknown[] }[] }[] };
    assert.equal(page.groups[0].monitors[0].daily_uptime.length, 2);
    for (const query of ['', '?days=90']) assert.equal((await get(`/api/checks/shop/daily-uptime${query}`) as unknown[]).length, 2, query);
  });

  it('comes with a new account as an example that is up', async () => {
    t.sites(up);
    await t.post('/api/auth/register', { email: 'new@site.test', password: 'password1', name: 'New' });
    assert.deepEqual(rows("SELECT name, url, current_status, check_interval_seconds FROM monitors WHERE name <> 'M'"),
      [['LiveDetector (Demo)', 'https://livedetector.softween.com', 'up', 300]]);
    assert.equal(checks().length, 1);
  });
});
