import { CRON_BATCH_SIZE, TURKEY_BATCH_SIZE } from 'shared';
import type { Monitor } from 'shared';
import { pingMonitor, type MonitorRow } from '../services/ping.service';
import { announceChanges, recordChecks } from '../services/check.service';
import { isInMaintenanceWindow } from '../services/monitor.service';
import { sendSlowResponseNotification } from '../services/notification.service';
import { runCleanup } from '../services/cleanup.service';
import { checkExpiredHeartbeats } from '../services/heartbeat.service';
import { checkSSLExpiry } from '../services/ssl.service';
import { pingTurkeySite } from '../services/turkey-ping.service';
import { seedTurkeySites } from '../services/turkey-seed.service';
import { generateWeeklyBlogContent } from '../services/blog.service';
import { generateAIBlogContent } from '../services/ai-blog.service';
import type { Env } from '../env';

/** Six at a time: that is how many requests a Worker keeps waiting. A seventh would spend its time limit in the queue. */
async function sixAtATime<T, R>(items: T[], run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  const queue = items.entries();
  await Promise.all(Array.from({ length: 6 }, async () => {
    for (const [i, item] of queue) results[i] = await run(item);
  }));
  return results;
}

/** Checks the monitors whose interval is over and tells their owners what changed. */
async function checkMonitors(env: Env): Promise<{ checked: number; changed: number }> {
  // Due is what would be late at the next run, in five minutes; one of them is slack for the clock
  const due = await env.DB.prepare(
    `SELECT id, url, method, expected_status, timeout_ms, check_keyword, maintenance_start, maintenance_end, custom_headers, monitor_type, port
     FROM monitors
     WHERE is_active = 1
       AND (last_checked_at IS NULL OR last_checked_at <= datetime('now', (240 - check_interval_seconds) || ' seconds'))
     ORDER BY last_checked_at`,
  ).all<MonitorRow & Pick<Monitor, 'maintenance_start' | 'maintenance_end'>>();
  const batch = due.results.filter((m) => !isInMaintenanceWindow(m)).slice(0, CRON_BATCH_SIZE);

  const results = await sixAtATime(batch, (monitor) => pingMonitor(monitor, env.SRE_PROBE_HEADER_SECRET));
  const changes = await recordChecks(env, results);
  await announceChanges(env, changes);
  await Promise.allSettled(
    results
      .filter((r) => r.status === 'up' && r.responseTime)
      .map((r) => sendSlowResponseNotification(r.monitorId, r.responseTime!, env)),
  );
  return { checked: results.length, changed: changes.length };
}

export async function handleScheduled(
  _controller: ScheduledController,
  env: Env,
): Promise<void> {
  const cronStart = Date.now();

  // 1. Check the monitors that are due
  const { checked, changed } = await checkMonitors(env);

  // 2. Run daily cleanup
  await runCleanup(env);

  // 3. Check expired heartbeat monitors
  await checkExpiredHeartbeats(env);

  // 4. Run SSL check once per day
  const lastSslCheck = await env.KV.get('cron:last_ssl_check');
  const today = new Date().toISOString().split('T')[0];
  if (lastSslCheck !== today) {
    await checkSSLExpiry(env);
    await env.KV.put('cron:last_ssl_check', today);
  }

  // 5. Turkey site monitoring
  await handleTurkeyChecks(env);

  // 6. Weekly template blog generation (runs on Saturdays around 03:00 UTC)
  const now = new Date();
  const lastBlogGen = await env.KV.get('cron:last_blog_gen');
  const weekKey = `${now.getFullYear()}-W${Math.ceil((now.getTime() - new Date(now.getFullYear(), 0, 1).getTime()) / 604800000)}`;
  if (lastBlogGen !== weekKey && now.getUTCDay() === 6 && now.getUTCHours() >= 3) {
    await generateWeeklyBlogContent(env);
    await env.KV.put('cron:last_blog_gen', weekKey);
  }

  // 7. AI-powered blog generation (runs on Sundays around 04:00 UTC)
  const lastAiBlogGen = await env.KV.get('cron:last_ai_blog_gen');
  if (lastAiBlogGen !== weekKey && now.getUTCDay() === 0 && now.getUTCHours() >= 4) {
    await generateAIBlogContent(env);
    await env.KV.put('cron:last_ai_blog_gen', weekKey);
  }

  // Log cron execution summary
  const cronDuration = Date.now() - cronStart;
  console.log(JSON.stringify({
    event: 'cron_complete',
    durationMs: cronDuration,
    monitorsChecked: checked,
    statusChanges: changed,
  }));
}

async function handleTurkeyChecks(env: Env): Promise<void> {
  // Ensure sites are seeded
  await seedTurkeySites(env);

  const sites = await env.DB.prepare(
    'SELECT id, name, url, current_status FROM turkey_sites WHERE is_active = 1',
  ).all<{ id: string; name: string; url: string; current_status: string }>();

  if (!sites.results.length) return;

  // Round-robin batching
  const offsetStr = await env.KV.get('cron:turkey_offset');
  let offset = offsetStr ? parseInt(offsetStr, 10) : 0;
  if (offset >= sites.results.length) offset = 0;

  const batch = sites.results.slice(offset, offset + TURKEY_BATCH_SIZE);
  const nextOffset = offset + TURKEY_BATCH_SIZE >= sites.results.length ? 0 : offset + TURKEY_BATCH_SIZE;
  await env.KV.put('cron:turkey_offset', String(nextOffset));

  // Ping all sites in batch
  const results = await Promise.all(batch.map((site) => pingTurkeySite(site)));

  // Batch insert checks
  if (results.length > 0) {
    const insertStmt = env.DB.prepare(
      'INSERT INTO turkey_checks (id, site_id, status, status_code, response_time_ms, error_message) VALUES (?, ?, ?, ?, ?, ?)',
    );
    const insertBatch = results.map((r) =>
      insertStmt.bind(crypto.randomUUID(), r.siteId, r.status, r.statusCode, r.responseTime, r.error),
    );
    await env.DB.batch(insertBatch);
  }

  // Batch update site statuses
  const updateStmt = env.DB.prepare(
    "UPDATE turkey_sites SET current_status = ?, last_response_time_ms = ?, last_checked_at = datetime('now') WHERE id = ?",
  );
  const updateBatch = results.map((r) =>
    updateStmt.bind(r.status, r.responseTime, r.siteId),
  );
  await env.DB.batch(updateBatch);

  // Handle status changes - create/resolve incidents (batched)
  const incidentInserts = results
    .filter((r) => r.previousStatus === 'up' && r.status === 'down')
    .map((r) =>
      env.DB.prepare('INSERT INTO turkey_incidents (id, site_id, cause) VALUES (?, ?, ?)')
        .bind(crypto.randomUUID(), r.siteId, r.error),
    );
  const incidentResolves = results
    .filter((r) => r.previousStatus === 'down' && r.status === 'up')
    .map((r) =>
      env.DB.prepare("UPDATE turkey_incidents SET resolved_at = datetime('now') WHERE site_id = ? AND resolved_at IS NULL")
        .bind(r.siteId),
    );
  if (incidentInserts.length > 0 || incidentResolves.length > 0) {
    await env.DB.batch([...incidentInserts, ...incidentResolves]);
  }
}

async function handleStatusChange(change: PingResult, env: Env): Promise<void> {
  if (change.status === 'down' && change.previousStatus === 'up') {
    // Site went down - create incident
    await env.DB.prepare(
      'INSERT INTO incidents (id, monitor_id, cause) VALUES (?, ?, ?)',
    )
      .bind(crypto.randomUUID(), change.monitorId, change.error)
      .run();

    await sendStatusNotification(change.monitorId, 'down', change.error, env);
  } else if (change.status === 'up' && change.previousStatus === 'down') {
    // Site recovered - resolve incident
    await env.DB.prepare(
      "UPDATE incidents SET resolved_at = datetime('now') WHERE monitor_id = ? AND resolved_at IS NULL",
    )
      .bind(change.monitorId)
      .run();

    await sendStatusNotification(change.monitorId, 'up', null, env);
  }
}
