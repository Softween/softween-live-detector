import { MAX_HEARTBEATS_PER_USER } from 'shared';
import type { HeartbeatMonitor } from 'shared';
import type { Env } from '../env';
import { sendStatusNotification } from './notification.service';

export async function listHeartbeats(env: Env, userId: string): Promise<HeartbeatMonitor[]> {
  const result = await env.DB.prepare(
    'SELECT * FROM heartbeat_monitors WHERE user_id = ? ORDER BY created_at DESC',
  ).bind(userId).all<HeartbeatMonitor>();
  return result.results;
}

export async function createHeartbeat(
  env: Env,
  userId: string,
  data: { name: string; expected_interval_seconds: number; grace_period_seconds: number },
): Promise<HeartbeatMonitor> {
  const count = await env.DB.prepare(
    'SELECT COUNT(*) as count FROM heartbeat_monitors WHERE user_id = ?',
  ).bind(userId).first<{ count: number }>();

  if (count && count.count >= MAX_HEARTBEATS_PER_USER) {
    throw new Error(`Maksimum ${MAX_HEARTBEATS_PER_USER} heartbeat monitör ekleyebilirsiniz`);
  }

  const id = crypto.randomUUID();
  const token = crypto.randomUUID().replace(/-/g, '');

  await env.DB.prepare(
    `INSERT INTO heartbeat_monitors (id, user_id, name, token, expected_interval_seconds, grace_period_seconds)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).bind(id, userId, data.name, token, data.expected_interval_seconds, data.grace_period_seconds).run();

  return (await env.DB.prepare('SELECT * FROM heartbeat_monitors WHERE id = ?').bind(id).first<HeartbeatMonitor>())!;
}

export async function deleteHeartbeat(env: Env, id: string, userId: string): Promise<boolean> {
  const result = await env.DB.prepare(
    'DELETE FROM heartbeat_monitors WHERE id = ? AND user_id = ?',
  ).bind(id, userId).run();
  return result.meta.changes > 0;
}

/** Records a ping, or a failure the job reports itself, and tells the owner when that changed the status. */
export async function handleHeartbeatPing(
  env: Env,
  token: string,
  ctx: Pick<ExecutionContext, 'waitUntil'>,
  fail?: boolean,
): Promise<boolean> {
  const hb = await env.DB.prepare(
    'SELECT id FROM heartbeat_monitors WHERE token = ?',
  ).bind(token).first<Pick<HeartbeatMonitor, 'id'>>();

  if (!hb) return false;

  const down = "UPDATE heartbeat_monitors SET status = 'down', updated_at = datetime('now') WHERE id = ?";
  const up = "UPDATE heartbeat_monitors SET status = 'up', last_ping_at = datetime('now'), updated_at = datetime('now') WHERE id = ?";

  // The condition is in the UPDATE: of two pings at the same moment only one changes the status and sends the message
  const { meta } = await env.DB.prepare(fail ? `${down} AND status != 'down'` : `${up} AND status = 'down'`).bind(hb.id).run();
  if (meta.changes > 0) {
    ctx.waitUntil(sendStatusNotification(hb.id, fail ? 'down' : 'up', fail ? 'The job reported a failure' : null, env, 'heartbeat'));
  } else if (!fail) {
    await env.DB.prepare(up).bind(hb.id).run();
  }

  return true;
}

/** Marks the heartbeats whose ping did not arrive within interval and grace period as down and tells their owners. */
export async function checkExpiredHeartbeats(env: Env): Promise<void> {
  // One statement finds and marks them: of two runs at the same time only one gets a row back
  const expired = await env.DB.prepare(
    `UPDATE heartbeat_monitors SET status = 'down', updated_at = datetime('now')
     WHERE status != 'down'
       AND last_ping_at IS NOT NULL
       AND datetime(last_ping_at, '+' || (expected_interval_seconds + grace_period_seconds) || ' seconds') < datetime('now')
     RETURNING id`,
  ).all<Pick<HeartbeatMonitor, 'id'>>();

  await Promise.allSettled(
    expired.results.map((hb) => sendStatusNotification(hb.id, 'down', 'No ping arrived in time', env, 'heartbeat')),
  );
}
