// The public Türkiye page names institutions: only an outage that we really measured may stand there.
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import type { TurkeyDashboard } from 'shared';
import { handleScheduled, setup } from './harness.ts';

let t: ReturnType<typeof setup>;
let answers: Record<string, number | null>;

beforeEach(() => {
  t = setup();
  answers = {};
  t.sites((url) => {
    const status = answers[url.hostname] === undefined ? 200 : answers[url.hostname];
    if (status === null) throw new Error('The operation was aborted');
    return new Response(null, { status });
  });
  for (const [id, url] of [['bank', 'https://bank.test/'], ['shop', 'https://shop.test/'], ['post', 'https://post.test/']]) {
    t.sqlite.prepare("INSERT INTO turkey_sites (id, name, url, category, is_active) VALUES (?, ?, ?, 'banking', 1)").run(id, id, url);
  }
});

let clock = 0;
/** One run of the schedule; the checks before it move ten minutes back. */
async function run() {
  t.sqlite.prepare("UPDATE turkey_checks SET checked_at = datetime(checked_at, '-10 minutes')").run();
  await handleScheduled({ scheduledTime: clock++ } as unknown as ScheduledController, t.env);
}
const page = async () => await (await t.post('/api/turkey', {}, { method: 'GET' })).json() as TurkeyDashboard;
const site = async (id: string) => (await page()).categories.flatMap((c) => c.sites).find((s) => s.id === id)!;
const incidents = () => t.sqlite.prepare('SELECT site_id, resolved_at IS NULL AS open FROM turkey_incidents').all().map((row) => Object.values(row));

describe('a Türkiye site', () => {
  it('that turns us away, or never answers, is not measured, and no outage', async () => {
    Object.assign(answers, { 'shop.test': 403, 'post.test': null });
    for (let i = 0; i < 3; i++) await run();
    assert.deepEqual([(await site('shop')).current_status, (await site('shop')).uptime_percentage], ['unknown', null]);
    assert.deepEqual([(await site('post')).current_status, (await site('post')).uptime_percentage], ['unknown', null]);
    const { overall_status, total_sites, sites_up, sites_down, sites_unmeasured, recent_incidents } = await page();
    assert.deepEqual({ overall_status, total_sites, sites_up, sites_down, sites_unmeasured, recent_incidents },
      { overall_status: 'all_up', total_sites: 3, sites_up: 1, sites_down: 0, sites_unmeasured: 2, recent_incidents: [] });
  });

  it('is down when it fails twice in a row, one outage until it answers again', async () => {
    await run();
    answers['bank.test'] = 500;
    await run();
    assert.deepEqual([(await site('bank')).current_status, incidents()], ['unknown', []]);
    answers['bank.test'] = null;
    await run();
    await run();
    assert.deepEqual([(await site('bank')).current_status, incidents()], ['down', [['bank', 1]]]);
    assert.equal((await site('bank')).uptime_percentage, 33.33); // one up, two down, the unconfirmed one left out
    assert.equal((await page()).overall_status, 'major_outage');
    answers['bank.test'] = 200;
    await run();
    assert.deepEqual([(await site('bank')).current_status, incidents()], ['up', [['bank', 0]]]);
  });

  it('is not down after a refusal and one failure', async () => {
    await run();
    for (const status of [429, null, 503, null]) {
      answers['shop.test'] = status;
      await run();
      assert.equal((await site('shop')).current_status, 'unknown', String(status));
    }
    assert.deepEqual(incidents(), []);
  });

  it('is not down while our own line is cut', async () => {
    await run();
    t.cutLine();
    for (let i = 0; i < 3; i++) await run();
    assert.deepEqual([(await site('bank')).current_status, incidents()], ['unknown', []]);
  });

  it('has no outage from before refusals were told apart', async () => {
    t.sqlite.prepare("INSERT INTO turkey_incidents (id, site_id, started_at, cause) VALUES ('old', 'shop', '2026-12-31 20:00:00', 'HTTP 403')").run();
    assert.deepEqual((await page()).recent_incidents, []);
    assert.deepEqual(await (await t.post('/api/turkey/incidents', {}, { method: 'GET' })).json(), []);
  });
});

it('the weekly articles tell no outages', async () => {
  const { generateWeeklyBlogContent } = await import('../src/services/blog.service.ts');
  await run();
  assert.equal(await generateWeeklyBlogContent(t.env), 1);
  assert.equal(await generateWeeklyBlogContent(t.env), 0); // once a week
  assert.deepEqual(t.sqlite.prepare('SELECT category FROM blog_posts').all().map((row) => row.category), ['analiz']);
});
