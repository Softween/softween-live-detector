import { sendEmail, buildDownEmailHtml, buildUpEmailHtml, buildSlowResponseEmailHtml } from '../lib/resend';
import { ESTABLISHED } from '../lib/limits';
import type { Env } from '../env';

async function sendTelegramMessage(botToken: string, chatId: string, text: string): Promise<boolean> {
  try {
    const response = await fetch(
      `https://api.telegram.org/bot${botToken}/sendMessage`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML' }),
      },
    );
    return response.ok;
  } catch {
    return false;
  }
}

// An address nobody verified may be a stranger's
async function sendAlertEmail(
  user: { email: string; email_verified: number; established: number; email_enabled: number | null },
  subject: string,
  html: string,
  env: Env,
) {
  if (user.email_verified !== 1 || user.email_enabled === 0) return 'refused';
  return sendEmail({ kind: user.established === 1 ? 'alert' : 'alert_new', to: user.email, subject, html }, '', env);
}

// Only these fixed names reach the SQL below. A heartbeat has no address of its own, and its ping address is a secret
const SOURCES = {
  monitor: { table: 'monitors', url: 'm.url', log: 'notification_log', logId: 'monitor_id' },
  heartbeat: { table: 'heartbeat_monitors', url: 'NULL', log: 'heartbeat_notification_log', logId: 'heartbeat_id' },
} as const;

export async function sendStatusNotification(
  monitorId: string,
  type: 'down' | 'up',
  errorMessage: string | null,
  env: Env,
  source: keyof typeof SOURCES = 'monitor',
): Promise<void> {
  const { table, url: urlColumn, log, logId } = SOURCES[source];
  const monitor = await env.DB.prepare(
    `SELECT m.name, ${urlColumn} AS url, m.user_id, u.email, u.email_verified, ${ESTABLISHED} AS established, ns.email_enabled, ns.cooldown_minutes, ns.webhook_url, ns.webhook_enabled,
            ns.telegram_enabled, ns.telegram_bot_token, ns.telegram_chat_id
     FROM ${table} m
     JOIN users u ON m.user_id = u.id
     LEFT JOIN notification_settings ns ON u.id = ns.user_id
     WHERE m.id = ?`,
  )
    .bind(monitorId)
    .first<{
      name: string;
      url: string | null;
      user_id: string;
      email: string;
      email_verified: number;
      established: number;
      email_enabled: number | null;
      cooldown_minutes: number | null;
      webhook_url: string | null;
      webhook_enabled: number | null;
      telegram_enabled: number | null;
      telegram_bot_token: string | null;
      telegram_chat_id: string | null;
    }>();

  if (!monitor) return;
  const url = monitor.url ?? `${env.FRONTEND_URL}/heartbeats`;

  const cooldownMinutes = monitor.cooldown_minutes || 15;
  const recentNotification = await env.DB.prepare(
    `SELECT id FROM ${log}
     WHERE ${logId} = ? AND type = ? AND sent_at > datetime('now', '-' || ? || ' minutes')
     LIMIT 1`,
  )
    .bind(monitorId, type, cooldownMinutes)
    .first();

  if (recentNotification) return;

  const subject =
    type === 'down'
      ? `[DOWN] ${monitor.name} erişilemez durumda`
      : `[UP] ${monitor.name} tekrar aktif`;

  const html =
    type === 'down'
      ? buildDownEmailHtml(monitor.name, url, errorMessage || 'Bilinmeyen hata', source)
      : buildUpEmailHtml(monitor.name, url, source);

  const mail = await sendAlertEmail(monitor, subject, html, env);

  // Logged without a mail too: the log is also the cooldown of the webhook and Telegram
  if (mail !== 'failed') {
    await env.DB.prepare(
      `INSERT INTO ${log} (id, user_id, ${logId}, type)
       VALUES (?, ?, ?, ?)`,
    )
      .bind(crypto.randomUUID(), monitor.user_id, monitorId, type)
      .run();
  }

  // Webhook notification: Slack reads `text` and refuses a message without it, Discord reads the rest
  if (monitor.webhook_enabled === 1 && monitor.webhook_url) {
    try {
      const color = type === 'down' ? 0xef4444 : 0x22c55e;
      const title = type === 'down'
        ? `🔴 ${monitor.name} is DOWN`
        : `🟢 ${monitor.name} is back UP`;
      const desc = type === 'down'
        ? `${url}\n${errorMessage || 'Unknown error'}`
        : source === 'heartbeat' ? `${url}\nIts ping arrived again.` : `${url} is responding again.`;

      await fetch(monitor.webhook_url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: `${title}\n${desc}`,
          content: title,
          embeds: [{
            title,
            description: desc,
            color,
            timestamp: new Date().toISOString(),
            footer: { text: 'LiveDetector' },
          }],
        }),
      });
    } catch { /* webhook is best-effort */ }
  }

  // Telegram notification
  if (monitor.telegram_enabled === 1 && monitor.telegram_bot_token && monitor.telegram_chat_id) {
    const text = type === 'down'
      ? `🔴 <b>${monitor.name}</b> is DOWN\n${url}\n${errorMessage || 'Unknown error'}`
      : `🟢 <b>${monitor.name}</b> is back UP\n${url}`;
    await sendTelegramMessage(monitor.telegram_bot_token, monitor.telegram_chat_id, text);
  }
}

export async function sendSlowResponseNotification(
  monitorId: string,
  responseTime: number,
  env: Env,
): Promise<void> {
  const monitor = await env.DB.prepare(
    `SELECT m.name, m.url, m.user_id, u.email, u.email_verified, ${ESTABLISHED} AS established,
            ns.email_enabled, ns.cooldown_minutes, ns.webhook_url, ns.webhook_enabled,
            ns.slow_threshold_ms, ns.slow_alert_enabled,
            ns.telegram_enabled, ns.telegram_bot_token, ns.telegram_chat_id
     FROM monitors m
     JOIN users u ON m.user_id = u.id
     LEFT JOIN notification_settings ns ON u.id = ns.user_id
     WHERE m.id = ?`,
  )
    .bind(monitorId)
    .first<{
      name: string;
      url: string;
      user_id: string;
      email: string;
      email_verified: number;
      established: number;
      email_enabled: number | null;
      cooldown_minutes: number | null;
      webhook_url: string | null;
      webhook_enabled: number | null;
      slow_threshold_ms: number | null;
      slow_alert_enabled: number | null;
      telegram_enabled: number | null;
      telegram_bot_token: string | null;
      telegram_chat_id: string | null;
    }>();

  if (!monitor) return;
  if (monitor.slow_alert_enabled !== 1 || !monitor.slow_threshold_ms) return;
  if (responseTime <= monitor.slow_threshold_ms) return;

  const cooldownMinutes = monitor.cooldown_minutes || 15;
  const recentNotification = await env.DB.prepare(
    `SELECT id FROM notification_log
     WHERE monitor_id = ? AND type = 'slow' AND sent_at > datetime('now', '-' || ? || ' minutes')
     LIMIT 1`,
  )
    .bind(monitorId, cooldownMinutes)
    .first();

  if (recentNotification) return;

  const subject = `[SLOW] ${monitor.name} yavaş yanıt veriyor (${responseTime}ms)`;
  const html = buildSlowResponseEmailHtml(monitor.name, monitor.url, responseTime, monitor.slow_threshold_ms);

  const mail = await sendAlertEmail(monitor, subject, html, env);

  // Logged without a mail too: the log is also the cooldown of the webhook and Telegram
  if (mail !== 'failed') {
    await env.DB.prepare(
      `INSERT INTO notification_log (id, user_id, monitor_id, type)
       VALUES (?, ?, ?, 'slow')`,
    )
      .bind(crypto.randomUUID(), monitor.user_id, monitorId)
      .run();
  }

  if (monitor.webhook_enabled === 1 && monitor.webhook_url) {
    try {
      const title = `🟡 ${monitor.name} is SLOW (${responseTime}ms)`;
      const desc = `${monitor.url}\nResponse time: ${responseTime}ms (threshold: ${monitor.slow_threshold_ms}ms)`;
      await fetch(monitor.webhook_url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: `${title}\n${desc}`,
          content: title,
          embeds: [{
            title,
            description: desc,
            color: 0xf59e0b,
            timestamp: new Date().toISOString(),
            footer: { text: 'LiveDetector' },
          }],
        }),
      });
    } catch { /* webhook is best-effort */ }
  }

  // Telegram notification for slow response
  if (monitor.telegram_enabled === 1 && monitor.telegram_bot_token && monitor.telegram_chat_id) {
    const text = `🟡 <b>${monitor.name}</b> is SLOW\n${monitor.url}\nResponse time: ${responseTime}ms (threshold: ${monitor.slow_threshold_ms}ms)`;
    await sendTelegramMessage(monitor.telegram_bot_token, monitor.telegram_chat_id, text);
  }
}
