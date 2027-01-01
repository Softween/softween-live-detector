// A job that stops sending its signal: its owner hears of it once, and once more when the signal is back.
import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';
import { checkExpiredHeartbeats, handleScheduled, runCleanup, setup } from './harness.ts';

let t: ReturnType<typeof setup>;

beforeEach(() => {
  t = setup();
  t.addUser('jane', true);
  t.sqlite.exec("INSERT INTO notification_settings (id, user_id, webhook_url, webhook_enabled) VALUES ('s', 'jane', 'https://hook.test/', 1)");
});

/** A heartbeat of jane, due every 5 minutes with one of grace; `pingedAgo` in minutes, never pinged without it. */
function addHeartbeat(id: string, pingedAgo?: number, status = pingedAgo === undefined ? 'unknown' : 'up') {
  t.sqlite.prepare("INSERT INTO heartbeat_monitors (id, user_id, name, token, status, last_ping_at) VALUES (?, 'jane', ?, ?, ?, datetime('now', ?))")
    .run(id, id, `token-${id}`, status, pingedAgo === undefined ? null : `-${pingedAgo} minutes`);
}
const ping = (id: string, fail = false) => t.post(`/api/heartbeat/ping/token-${id}${fail ? '/fail' : ''}`, {});
const status = (id: string) => t.sqlite.prepare('SELECT status FROM heartbeat_monitors WHERE id = ?').get(id)?.status;
const subjects = () => t.mails.map((mail) => mail.subject);
const texts = () => t.webhooks.map((body) => JSON.parse(body).text);
const DOWN = '[DOWN] backup erişilemez durumda';
const UP = '[UP] backup tekrar aktif';

describe('a heartbeat', () => {
  it('that stays away is told once by the schedule, and its return once', async () => {
    addHeartbeat('backup', 7);
    await handleScheduled({} as ScheduledController, t.env);
    await handleScheduled({} as ScheduledController, t.env);
    assert.deepEqual([status('backup'), subjects()], ['down', [DOWN]]);
    await ping('backup');
    await ping('backup');
    assert.deepEqual([status('backup'), subjects()], ['up', [DOWN, UP]]);
    assert.deepEqual(texts(), [
      '🔴 backup is DOWN\nhttps://livedetector.test/heartbeats\nNo ping arrived in time',
      '🟢 backup is back UP\nhttps://livedetector.test/heartbeats\nIts ping arrived again.',
    ]);
    assert.doesNotMatch(t.mails.map((mail) => mail.html).join() + t.webhooks.join(), /token-backup|sitesi/);
  });

  it('is told once when two runs of the schedule overlap', async () => {
    addHeartbeat('backup', 7);
    t.sqlite.exec('UPDATE notification_settings SET cooldown_minutes = 1');
    await Promise.all([checkExpiredHeartbeats(t.env), checkExpiredHeartbeats(t.env)]);
    assert.deepEqual([subjects(), t.webhooks.length], [[DOWN], 1]);
  });

  it('is left alone while in time, never pinged or down already', async () => {
    addHeartbeat('in-time', 5);
    addHeartbeat('never-pinged');
    addHeartbeat('down-before', 7, 'down');
    await checkExpiredHeartbeats(t.env);
    assert.deepEqual([status('in-time'), status('never-pinged'), t.mails.length, t.webhooks.length], ['up', 'unknown', 0, 0]);
  });

  it('that reports a failure itself is told once too', async () => {
    addHeartbeat('backup', 1);
    await ping('backup', true);
    await ping('backup', true);
    assert.deepEqual([status('backup'), subjects()], ['down', [DOWN]]);
    assert.match(t.webhooks[0], /The job reported a failure/);
  });

  it('follows the switches, the verified address and the cooldown of its owner', async () => {
    t.sqlite.exec('UPDATE notification_settings SET email_enabled = 0');
    addHeartbeat('backup', 7);
    await checkExpiredHeartbeats(t.env);
    assert.deepEqual([t.mails.length, t.webhooks.length], [0, 1]);
    await ping('backup');
    await ping('backup', true);
    assert.equal(t.webhooks.length, 2, 'down again within the cooldown');

    t.sqlite.exec('UPDATE notification_settings SET email_enabled = 1, webhook_enabled = 0; UPDATE users SET email_verified = 0');
    addHeartbeat('other', 7);
    await checkExpiredHeartbeats(t.env);
    assert.deepEqual([status('other'), t.mails.length, t.webhooks.length], ['down', 0, 2]);
  });

  it('leaves log rows that go with it and after their time', async () => {
    const log = () => t.sqlite.prepare('SELECT type FROM heartbeat_notification_log').all().map((row) => row.type);
    addHeartbeat('backup', 7);
    await checkExpiredHeartbeats(t.env);
    assert.deepEqual(log(), ['down']);
    t.sqlite.exec("UPDATE heartbeat_notification_log SET sent_at = datetime('now', '-91 days')");
    await runCleanup(t.env);
    assert.deepEqual(log(), []);
    await ping('backup');
    t.sqlite.exec("DELETE FROM heartbeat_monitors WHERE id = 'backup'");
    assert.deepEqual(log(), []);
  });
});
