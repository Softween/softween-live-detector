import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import type { MailKind } from '../src/lib/limits.ts';
import { limits, runCleanup, sendEmail, sendSlowResponseNotification, sendStatusNotification, setup } from './harness.ts';

const { INVITES_PER_TEAM, MAIL_LIMITS, RESETS_PER_HOUR, mailboxOf, networkOf } = limits;
const KINDS = Object.keys(MAIL_LIMITS) as MailKind[];
const NOON = Date.UTC(2026, 11, 30, 12);

const realFetch = globalThis.fetch;
let errors: string[] = [];
let t: ReturnType<typeof setup>;

beforeEach(() => {
  mock.timers.enable({ apis: ['Date'], now: NOON });
  errors = [];
  mock.method(console, 'error', (...args: unknown[]) => void errors.push(args.join(' ')));
  t = setup();
});

afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
  globalThis.fetch = realFetch;
});

const mail = (kind: MailKind, to: string) => sendEmail({ kind, to, subject: 's', html: 'h' }, '', t.env);
const tomorrow = () => mock.timers.setTime(NOON + 86_400_000);

describe('keys', () => {
  it('counts an IPv6 caller by its /64 and an IPv4 caller by its address', () => {
    assert.equal(networkOf('203.0.113.7'), '203.0.113.7');
    assert.equal(networkOf('2001:db8:1:2:3:4:5:6'), '2001:db8:1:2::/64');
    assert.equal(networkOf('2001:DB8:1:2::9'), '2001:db8:1:2::/64');
    assert.equal(networkOf('2001:db8::9'), '2001:db8:0:0::/64');
    assert.equal(networkOf('2001:db8::1:2:3:4:5'), '2001:db8:0:1::/64');
    assert.equal(networkOf('::1'), '0:0:0:0::/64');
  });

  it('counts the spellings of one mailbox together', () => {
    assert.equal(mailboxOf('Jane.Doe+x@Gmail.com'), 'janedoe@gmail.com');
    assert.equal(mailboxOf('j.a.nedoe@googlemail.com'), 'janedoe@gmail.com');
    assert.equal(mailboxOf('Jane.Doe+x@Site.test'), 'jane.doe@site.test');
  });
});

describe('sendEmail ceilings', () => {
  for (const kind of KINDS) {
    it(`${kind}: refuses the mail after the last one of the day, alerts once and leaves the other kinds alone`, async () => {
      t.setCount(`mail:${kind}:all`, MAIL_LIMITS[kind].total - 1);
      assert.equal(await mail(kind, 'last@site.test'), 'sent');
      for (const to of ['a@site.test', 'b@site.test', 'c@site.test']) assert.equal(await mail(kind, to), 'refused');
      assert.deepEqual(t.mails.map((m) => m.to), ['last@site.test']);
      assert.equal(errors.filter((line) => line.startsWith('[alert]')).length, 1);
      assert.deepEqual(t.sentry, [`[alert] Daily mail ceiling full: ${kind}, ${MAIL_LIMITS[kind].total} a day`]);

      for (const other of KINDS) {
        if (other !== kind) assert.equal(await mail(other, 'a@site.test'), 'sent', other);
      }
      tomorrow();
      assert.equal(await mail(kind, 'a@site.test'), 'sent');
    });

    const { perMailbox } = MAIL_LIMITS[kind];
    if (perMailbox) {
      it(`${kind}: refuses one mailbox after its own limit, aliases together, without using the total`, async () => {
        for (let i = 0; i < perMailbox; i++) assert.equal(await mail(kind, `x+${i}@site.test`), 'sent');
        assert.equal(await mail(kind, 'x+last@site.test'), 'refused');
        assert.equal(t.mails.length, perMailbox);
        assert.equal(t.count(`mail:${kind}:all`), perMailbox);
        assert.equal(await mail(kind, 'y@site.test'), 'sent');
      });
    }
  }

  it('verify: an alias of a stranger cannot use up the mails of the plain address', async () => {
    for (let i = 0; i < 3; i++) assert.equal(await mail('verify', 'x+0@site.test'), 'sent');
    assert.equal(await mail('verify', 'X+0@site.test'), 'refused');
    for (let i = 0; i < 3; i++) assert.equal(await mail('verify', 'x@site.test'), 'sent');
    assert.equal(await mail('verify', 'x@site.test'), 'refused');
  });

  it('leaves most of the 5,000 mails a day of the Cloudflare account, even when two of our days fall into one', () => {
    const ours = Object.values(MAIL_LIMITS).reduce((sum, { total }) => sum + total, 0);
    assert.ok(2 * ours <= 2000);
  });

  it('writes nothing for a refused mail once the alert is out', async () => {
    t.setCount('mail:invite:all', MAIL_LIMITS.invite.total);
    t.setCount('mail:alert:mailbox:x@site.test', MAIL_LIMITS.alert.perMailbox!);
    assert.equal(await mail('invite', 'x@site.test'), 'refused');
    await mail('invite', 'x@site.test');
    await mail('invite', 'x@site.test');
    const writes = t.writes();
    assert.equal(await mail('invite', 'x@site.test'), 'refused');
    assert.equal(await mail('alert', 'x@site.test'), 'refused');
    assert.equal(t.writes(), writes);
  });

  it('refuses when the counters cannot be read, and tells Sentry once a day', async () => {
    mock.timers.setTime(NOON + 10 * 86_400_000);
    t.breakCounters();
    for (const kind of KINDS) assert.equal(await mail(kind, 'a@site.test'), 'refused');
    assert.equal(t.mails.length, 0);
    assert.deepEqual(t.sentry, ['[alert] Counter store failed: every mail is refused, monitor alerts too']);
    mock.timers.setTime(NOON + 11 * 86_400_000);
    await mail('alert', 'a@site.test');
    assert.equal(t.sentry.length, 2);
  });

  it('takes line breaks and control characters out of the subject', async () => {
    await sendEmail({ kind: 'alert', to: 'a@site.test', subject: 'One\r\nBcc: x\u0000\u2028two', html: 'h' }, '', t.env);
    assert.equal(t.mails[0].subject, 'One Bcc: x two');
  });
});

describe('a mail the service does not take', () => {
  it('reaches Sentry once a day for each kind and reason, without the address', async () => {
    t.breakMail('E_SENDER_DOMAIN_NOT_AVAILABLE');
    for (const to of ['a@site.test', 'b@site.test']) assert.equal(await mail('reset', to), 'failed');
    assert.equal(await mail('alert', 'a@site.test'), 'failed');
    t.breakMail('E_RECIPIENT_SUPPRESSED');
    assert.equal(await mail('reset', 'c@site.test'), 'failed');
    assert.deepEqual(t.sentry, [
      '[alert] Mail not sent: reset, E_SENDER_DOMAIN_NOT_AVAILABLE',
      '[alert] Mail not sent: alert, E_SENDER_DOMAIN_NOT_AVAILABLE',
      '[alert] Mail not sent: reset, E_RECIPIENT_SUPPRESSED',
    ]);
    assert.doesNotMatch(errors.join(), /@/);
    tomorrow();
    await mail('reset', 'a@site.test');
    assert.equal(t.sentry.length, 4);
  });
});

describe('rateLimiter', () => {
  const forgot = (ip: string) => t.post('/api/auth/forgot-password', { email: 'nobody@site.test' }, { ip });

  it('takes one /64 for one caller', async () => {
    for (let i = 1; i <= 5; i++) assert.equal((await forgot(`2001:db8:1:2::${i}`)).status, 200);
    const refused = await forgot('2001:db8:1:2:ffff::1');
    assert.equal(refused.status, 429);
    assert.equal(refused.headers.get('Retry-After'), '300');
    assert.deepEqual(Object.keys((await refused.json()) as object), ['error', 'error_en']);
    const writes = t.writes();
    assert.equal((await forgot('2001:db8:1:2::1')).status, 429);
    assert.equal(t.writes(), writes);
    assert.equal((await forgot('2001:db8:1:3::1')).status, 200);
  });

  it('stops one network after 20 requests a day', async () => {
    for (let i = 1; i <= 20; i++) {
      assert.equal((await forgot('203.0.113.9')).status, 200);
      mock.timers.setTime(NOON + i * 300_000);
    }
    assert.equal((await forgot('203.0.113.9')).status, 429);
    assert.equal((await forgot('203.0.113.10')).status, 200);
  });

  it('refuses on a store error where mail is sent, and leaves login open', async () => {
    t.addUser('jane', true);
    t.breakCounters();
    const sending: [string, object][] = [
      ['/api/auth/register', { email: 'n@site.test', password: 'password1', name: 'N' }],
      ['/api/auth/forgot-password', { email: 'jane@site.test' }],
      ['/api/auth/resend-verification', {}],
      ['/api/teams/invite', { email: 'x@site.test' }],
    ];
    for (const [path, body] of sending) assert.equal((await t.post(path, body, { userId: 'jane' })).status, 429, path);
    assert.equal((await t.post('/api/auth/login', { email: 'nobody@site.test', password: 'x' })).status, 401);
    assert.equal(t.mails.length, 0);
  });
});

describe('registration and verification', () => {
  it('keeps the account when the ceiling is full, and the mail can be asked for the next day', async () => {
    t.setCount('mail:verify:all', MAIL_LIMITS.verify.total);
    const created = await t.post('/api/auth/register', { email: 'new@site.test', password: 'password1', name: 'New' });
    assert.equal(created.status, 201);
    assert.equal(t.mails.length, 0);

    const { id } = (await created.json()) as { id: string };
    const refused = await t.post('/api/auth/resend-verification', {}, { userId: id });
    assert.equal(refused.status, 429);
    assert.equal(refused.headers.get('Retry-After'), String(12 * 3600));

    tomorrow();
    assert.equal((await t.post('/api/auth/resend-verification', {}, { userId: id })).status, 200);
    assert.equal(t.mails.length, 1);
    assert.match(t.mails[0].html, /href="https:\/\/livedetector\.test\/verify-email\?token=[\w-]+"/);
  });

  it('keeps the account when the mail does not leave, and says so to the person who asks for it again', async () => {
    t.breakMail('E_INTERNAL_SERVER_ERROR');
    const created = await t.post('/api/auth/register', { email: 'new@site.test', password: 'password1', name: 'New' });
    assert.equal(created.status, 201);
    const { id } = (await created.json()) as { id: string };
    const failed = await t.post('/api/auth/resend-verification', {}, { userId: id });
    assert.equal(failed.status, 502);
    assert.deepEqual(Object.keys((await failed.json()) as object), ['error', 'error_en']);
    t.breakMail();
    assert.equal((await t.post('/api/auth/resend-verification', {}, { userId: id })).status, 200);
    assert.equal(t.mails.length, 1);
  });
});

describe('forgot-password', () => {
  const forgot = (email: string, ip: string) => t.post('/api/auth/forgot-password', { email }, { ip });

  it('answers the same for a known, an unknown and a refused address', async () => {
    t.addUser('jane', true);
    t.addUser('john', true);
    t.setCount('mail:reset:all', MAIL_LIMITS.reset.total - 1);
    for (const [email, ip] of [['jane', '203.0.113.1'], ['nobody', '203.0.113.2'], ['john', '203.0.113.3']]) {
      const answer = await forgot(`${email}@site.test`, ip);
      assert.deepEqual([answer.status, await answer.json()], [200, { success: true }], email);
    }
    assert.deepEqual(t.mails.map((m) => m.to), ['jane@site.test']);
  });

  it('answers the same for a known and an unknown address when the mail does not leave', async () => {
    t.addUser('jane', true);
    t.breakMail('E_INTERNAL_SERVER_ERROR');
    for (const name of ['jane', 'nobody']) {
      const answer = await forgot(`${name}@site.test`, '203.0.113.1');
      assert.deepEqual([answer.status, await answer.json()], [200, { success: true }], name);
    }
    assert.deepEqual(t.sentry, ['[alert] Mail not sent: reset, E_INTERNAL_SERVER_ERROR']);
  });

  it('keeps a share for accounts that are verified and a week old', async () => {
    t.addUser('jane', true, 7);
    t.addUser('young', true, 6);
    t.addUser('squatted', false);
    t.setCount('mail:reset_new:all', MAIL_LIMITS.reset_new.total - 1);
    for (const name of ['young', 'squatted', 'jane']) await forgot(`${name}@site.test`, '203.0.113.1');
    assert.deepEqual(t.mails.map((m) => m.to), ['young@site.test', 'jane@site.test']);
  });

  it('can be asked for again every hour, whatever others asked for this person', async () => {
    t.addUser('jane', true);
    for (let i = 0; i < 10; i++) await forgot('jane@site.test', `203.0.113.${i}`);
    assert.equal(t.mails.length, RESETS_PER_HOUR);
    mock.timers.setTime(NOON + 3_600_000);
    await forgot('jane@site.test', '203.0.113.200');
    assert.equal(t.mails.length, RESETS_PER_HOUR + 1);
  });

  it('counts per account: another spelling of the address is another account', async () => {
    t.addUser('jane', true, 1);
    t.addUser('JANE', false, 1);
    for (let i = 0; i < 3; i++) await forgot('JANE@site.test', '203.0.113.66');
    await forgot('jane@site.test', '203.0.113.1');
    assert.equal(t.mails.at(-1)?.to, 'jane@site.test');
  });
});

describe('addresses', () => {
  it('are refused above 254 characters wherever a stranger can enter one', async () => {
    t.addUser('jane', true);
    t.sqlite.prepare("INSERT INTO teams (id, name, owner_id) VALUES ('team', 'Acme', 'jane')").run();
    const longest = `${'a'.repeat(244)}@site.test`;
    const routes: [string, object][] = [
      ['/api/auth/register', { password: 'password1', name: 'N' }],
      ['/api/auth/login', { password: 'x' }],
      ['/api/auth/forgot-password', {}],
      ['/api/teams/invite', {}],
    ];
    for (const [path, body] of routes) {
      assert.equal((await t.post(path, { ...body, email: `a${longest}` }, { userId: 'jane' })).status, 400, path);
      assert.notEqual((await t.post(path, { ...body, email: longest }, { userId: 'jane' })).status, 400, path);
    }
    const { size } = t.sqlite.prepare('SELECT max(length(key)) AS size FROM rate_limits').get() as { size: number };
    assert.ok(size < 350, String(size));
  });
});

describe('team invites', () => {
  const invite = (userId: string, email: string, ip: string) => t.post('/api/teams/invite', { email }, { userId, ip });

  function addTeam(name: string, owner: string, verified = true) {
    t.addUser(owner, verified);
    t.sqlite.prepare('INSERT INTO teams (id, name, owner_id) VALUES (?, ?, ?)').run(`team-${owner}`, name, owner);
  }

  it('needs a verified address', async () => {
    addTeam('Acme', 'new', false);
    assert.equal((await invite('new', 'x@site.test', '203.0.113.1')).status, 403);
    assert.equal(t.mails.length, 0);
    assert.equal(t.count('invite:team-new'), 0);
  });

  it('shows a stranger only a harmless form of the team name, and never in the subject', async () => {
    const cases = [
      ["Şirin & Öğün'ün Ekibi-2024", 'Şirin &amp; Öğün&#39;ün Ekibi-2024 ekibine davet edildiniz.'],
      ['<a href="https://evil.test">Pay</a>\r\nnow', 'a href https evil test Pay a now ekibine davet edildiniz.'],
      ['Ara 0 532 123 45 67 hemen', 'Ara hemen ekibine davet edildiniz.'],
      ['Ara 0532-123-45-67', 'Ara ekibine davet edildiniz.'],
      ['+90 (532) 123 45 67', 'Bir ekibe davet edildiniz.'],
      ["://.@-'", 'Bir ekibe davet edildiniz.'],
      ['x'.repeat(60), `${'x'.repeat(40)} ekibine davet edildiniz.`],
    ];
    for (const [i, [name, sentence]] of cases.entries()) {
      addTeam(name, `owner${i}`);
      assert.equal((await invite(`owner${i}`, `x${i}@site.test`, `203.0.113.${i}`)).status, 200);
      const { html, subject } = t.mails[i];
      assert.ok(html.includes(`<p>${sentence}</p>`), `${name}: ${html}`);
      assert.equal(subject, 'LiveDetector - Ekip daveti');
    }
  });

  it(`stops a team after ${INVITES_PER_TEAM} a day and leaves other teams alone`, async () => {
    addTeam('Acme', 'jane');
    addTeam('Acme', 'john');
    for (let i = 0; i < INVITES_PER_TEAM; i++) {
      assert.equal((await invite('jane', `x${i}@site.test`, `203.0.113.${i}`)).status, 200);
    }
    const refused = await invite('jane', 'last@site.test', '203.0.113.200');
    assert.equal(refused.status, 429);
    assert.equal(refused.headers.get('Retry-After'), String(12 * 3600));
    assert.equal(t.mails.length, INVITES_PER_TEAM);
    assert.equal((await invite('john', 'last@site.test', '203.0.113.200')).status, 200);
  });

  it('says so when the ceiling of all invites is full', async () => {
    addTeam('Acme', 'jane');
    t.setCount('mail:invite:all', MAIL_LIMITS.invite.total);
    assert.equal((await invite('jane', 'x@site.test', '203.0.113.1')).status, 429);
    assert.equal(t.mails.length, 0);
  });

  it('says so when the mail does not leave', async () => {
    addTeam('Acme', 'jane');
    t.breakMail('E_RECIPIENT_SUPPRESSED');
    assert.equal((await invite('jane', 'x@site.test', '203.0.113.1')).status, 502);
  });
});

describe('monitor alerts', () => {
  function addMonitor(owner: string, verified: boolean, daysOld?: number) {
    t.addUser(owner, verified, daysOld);
    t.sqlite.prepare("INSERT INTO monitors (id, user_id, name, url) VALUES (?, ?, '<b>Shop</b>', 'https://shop.test')")
      .run(`m-${owner}`, owner);
    t.sqlite.prepare("INSERT INTO notification_settings (id, user_id, webhook_url, webhook_enabled) VALUES (?, ?, 'https://hook.test/', 1)")
      .run(`s-${owner}`, owner);
  }

  it('go by mail to a verified address, with the monitor name escaped', async () => {
    addMonitor('jane', true);
    await sendStatusNotification('m-jane', 'down', '<i>boom</i>', t.env);
    assert.deepEqual(t.mails.map((m) => [m.to, m.subject]), [['jane@site.test', '[DOWN] <b>Shop</b> erişilemez durumda']]);
    assert.match(t.mails[0].html, /&lt;b&gt;Shop&lt;\/b&gt;/);
    assert.match(t.mails[0].html, /&lt;i&gt;boom&lt;\/i&gt;/);
    assert.equal(t.webhooks.length, 1);
  });

  it('send no mail to an unverified address, while its webhook still works and keeps its cooldown', async () => {
    addMonitor('new', false);
    await sendStatusNotification('m-new', 'down', null, t.env);
    await sendStatusNotification('m-new', 'down', null, t.env);
    assert.equal(t.mails.length, 0);
    assert.equal(t.webhooks.length, 1);
    assert.equal(t.count('mail:alert:all'), 0);
  });

  it('of accounts younger than a week cannot use up those of the others', async () => {
    addMonitor('jane', true, 7);
    addMonitor('young', true, 6);
    t.setCount('mail:alert_new:all', MAIL_LIMITS.alert_new.total - 1);
    for (const type of ['down', 'up'] as const) await sendStatusNotification('m-young', type, null, t.env);
    await sendStatusNotification('m-jane', 'down', null, t.env);
    assert.deepEqual(t.mails.map((m) => m.to), ['young@site.test', 'jane@site.test']);
  });

  it('keep the webhook when the mail ceiling is full', async () => {
    addMonitor('jane', true);
    t.setCount('mail:alert:all', MAIL_LIMITS.alert.total);
    await sendStatusNotification('m-jane', 'down', null, t.env);
    assert.equal(t.mails.length, 0);
    assert.equal(t.webhooks.length, 1);
  });

  it('keep the webhook when the mail does not leave, and mail the next outage', async () => {
    addMonitor('jane', true);
    t.breakMail('E_INTERNAL_SERVER_ERROR');
    await sendStatusNotification('m-jane', 'down', null, t.env);
    assert.equal(t.webhooks.length, 1);
    t.breakMail();
    await sendStatusNotification('m-jane', 'down', null, t.env);
    assert.equal(t.mails.length, 1);
  });

  it('mail the end of an outage also when the mail about its start did not leave', async () => {
    addMonitor('jane', true);
    t.breakMail('E_INTERNAL_SERVER_ERROR');
    await sendStatusNotification('m-jane', 'down', null, t.env);
    t.breakMail();
    await sendStatusNotification('m-jane', 'up', null, t.env);
    assert.deepEqual(t.mails.map((m) => m.subject), ['[UP] <b>Shop</b> tekrar aktif']);
  });

  it('reach a webhook with the text that Slack asks for, also when the mail is switched off', async () => {
    addMonitor('jane', true);
    t.sqlite.exec('UPDATE notification_settings SET email_enabled = 0, slow_alert_enabled = 1, slow_threshold_ms = 500');
    await sendStatusNotification('m-jane', 'down', 'HTTP 500', t.env);
    await sendSlowResponseNotification('m-jane', 900, t.env);
    assert.equal(t.mails.length, 0);
    assert.deepEqual(t.webhooks.map((body) => JSON.parse(body).text), [
      '🔴 <b>Shop</b> is DOWN\nhttps://shop.test\nHTTP 500',
      '🟡 <b>Shop</b> is SLOW (900ms)\nhttps://shop.test\nResponse time: 900ms (threshold: 500ms)',
    ]);
  });

  it('can be tried out, and a channel that refuses the message is told', async () => {
    t.addUser('jane', true);
    const tryOut = async () => (await t.post('/api/webhooks/test', { url: 'https://hook.test/' }, { userId: 'jane' })).json();
    assert.deepEqual(await tryOut(), { success: true, status: 200 });
    assert.match(JSON.parse(t.webhooks[0]).text, /LiveDetector/);
    t.sites(() => new Response('no_service', { status: 404 }));
    assert.deepEqual(await tryOut(), { success: false, status: 404 });
  });
});

it('every mail comes from MAIL_FROM, the one address the binding allows', async () => {
  const config = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8');
  const sender = /"MAIL_FROM": "LiveDetector <(.+)>"/.exec(config)?.[1];
  assert.ok(sender && config.includes(`"allowed_sender_addresses": ["${sender}"]`), sender);
  await mail('alert', 'a@site.test');
  assert.equal(t.mails[0].from, t.env.MAIL_FROM);
});

it('the daily cleanup drops ended windows and keeps running ones', async () => {
  // unixepoch() is SQLite's own clock, not the mocked one
  t.sqlite.exec("INSERT INTO rate_limits VALUES ('ended', 9, unixepoch() - 1), ('running', 9, unixepoch() + 60)");
  await runCleanup(t.env);
  assert.deepEqual(t.sqlite.prepare('SELECT key FROM rate_limits').all().map((row) => row.key), ['running']);
});
