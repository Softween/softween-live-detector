import { html } from 'hono/html';
import type { Env } from '../env';
import { MAIL_LIMITS, mailboxOf, take, type MailKind } from './limits';
import { captureMessage } from './sentry';

interface SendEmailParams {
  kind: MailKind;
  to: string;
  subject: string;
  html: string;
}

/** Takes the day's counters of a mail: the recipient first, so a refused recipient uses nothing of the total. */
async function takeMail(db: D1Database, kind: MailKind, to: string): Promise<boolean> {
  const { total, perAddress, perMailbox } = MAIL_LIMITS[kind];
  if (perAddress && !(await take(db, `mail:${kind}:address:${to.toLowerCase()}`, perAddress)).allowed) return false;
  if (perMailbox && !(await take(db, `mail:${kind}:mailbox:${mailboxOf(to)}`, perMailbox)).allowed) return false;

  const { allowed, storeFailed } = await take(db, `mail:${kind}:all`, total);
  // One alert a day: only the first refusal gets this second key
  if (!allowed && !storeFailed && (await take(db, `mail:${kind}:alerted`, 1)).allowed) {
    const message = `[alert] Daily mail ceiling full: ${kind}, ${total} a day`;
    console.error(message);
    captureMessage(message, 'warning');
  }
  return allowed;
}

/**
 * Send an email through Cloudflare Email Service, within the daily ceilings of its kind.
 *
 * @param params  - kind, to, subject, html
 * @param _apiKey - DEPRECATED (kept for backward compat, unused)
 * @param env     - Worker env with DB, EMAIL, MAIL_FROM
 * @returns 'refused' when a ceiling is full or its counter cannot be read, 'failed' when the service did not take the mail
 */
export async function sendEmail(
  params: SendEmailParams,
  _apiKey: string,
  env: Pick<Env, 'DB' | 'EMAIL' | 'MAIL_FROM'>,
): Promise<'sent' | 'refused' | 'failed'> {
  if (!(await takeMail(env.DB, params.kind, params.to))) return 'refused';

  try {
    await env.EMAIL.send({
      to: params.to,
      from: env.MAIL_FROM,
      subject: params.subject.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' '),
      html: params.html,
    });
    return 'sent';
  } catch (err) {
    // The code only: the text of the error can hold the address
    const { code, name } = err as Error & { code?: string };
    const message = `[alert] Mail not sent: ${params.kind}, ${code ?? name}`;
    console.error(message);
    // One alert a day for each kind and code
    if ((await take(env.DB, `mail:${params.kind}:failed:${code ?? name}`, 1)).allowed) captureMessage(message, 'error');
    return 'failed';
  }
}

// The product keeps no time zone of an account and writes its mails in Turkish: Turkish time, and the mail says so
const mailTime = () =>
  `${new Date().toLocaleString('tr-TR', { timeZone: 'Europe/Istanbul', dateStyle: 'long', timeStyle: 'short' })} (Türkiye saati)`;

type AlertSource = 'monitor' | 'heartbeat';
const NOUN = { monitor: 'Site', heartbeat: 'Heartbeat' };

export function buildDownEmailHtml(monitorName: string, monitorUrl: string, error: string, source: AlertSource = 'monitor'): string {
  return String(html`
    <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
      <h2 style="color: #dc2626;">${NOUN[source]} Down Bildirimi</h2>
      <p><strong>${monitorName}</strong>${source === 'monitor' ? ' sitesi' : ''} erişilemez durumda.</p>
      <table style="width: 100%; border-collapse: collapse; margin: 16px 0;">
        <tr><td style="padding: 8px; border: 1px solid #e5e7eb; font-weight: bold;">URL</td><td style="padding: 8px; border: 1px solid #e5e7eb;">${monitorUrl}</td></tr>
        <tr><td style="padding: 8px; border: 1px solid #e5e7eb; font-weight: bold;">Hata</td><td style="padding: 8px; border: 1px solid #e5e7eb;">${error}</td></tr>
        <tr><td style="padding: 8px; border: 1px solid #e5e7eb; font-weight: bold;">Zaman</td><td style="padding: 8px; border: 1px solid #e5e7eb;">${mailTime()}</td></tr>
      </table>
      <p style="color: #6b7280; font-size: 12px;">LiveDetector</p>
    </div>
  `);
}

export function buildUpEmailHtml(monitorName: string, monitorUrl: string, source: AlertSource = 'monitor'): string {
  return String(html`
    <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
      <h2 style="color: #16a34a;">${NOUN[source]} Tekrar Aktif</h2>
      <p><strong>${monitorName}</strong>${source === 'monitor' ? ' sitesi' : ''} tekrar erişilebilir durumda.</p>
      <table style="width: 100%; border-collapse: collapse; margin: 16px 0;">
        <tr><td style="padding: 8px; border: 1px solid #e5e7eb; font-weight: bold;">URL</td><td style="padding: 8px; border: 1px solid #e5e7eb;">${monitorUrl}</td></tr>
        <tr><td style="padding: 8px; border: 1px solid #e5e7eb; font-weight: bold;">Zaman</td><td style="padding: 8px; border: 1px solid #e5e7eb;">${mailTime()}</td></tr>
      </table>
      <p style="color: #6b7280; font-size: 12px;">LiveDetector</p>
    </div>
  `);
}

export function buildPasswordResetEmailHtml(resetUrl: string): string {
  return String(html`
    <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
      <h2 style="color: #7c3aed;">Şifre Sıfırlama</h2>
      <p>Şifrenizi sıfırlamak için aşağıdaki butona tıklayın. Bu link 1 saat geçerlidir.</p>
      <div style="margin: 24px 0; text-align: center;">
        <a href="${resetUrl}" style="background: #7c3aed; color: white; padding: 12px 32px; border-radius: 8px; text-decoration: none; font-weight: 600;">Şifremi Sıfırla</a>
      </div>
      <p style="color: #6b7280; font-size: 13px;">Bu linki kopyalayıp tarayıcınıza yapıştırabilirsiniz:</p>
      <p style="color: #6b7280; font-size: 12px; word-break: break-all;">${resetUrl}</p>
      <p style="color: #9ca3af; font-size: 12px; margin-top: 24px;">Bu talebi siz yapmadıysanız bu emaili görmezden gelebilirsiniz.</p>
      <p style="color: #6b7280; font-size: 12px;">LiveDetector</p>
    </div>
  `);
}

export function buildEmailVerificationHtml(verifyUrl: string): string {
  return String(html`
    <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
      <h2 style="color: #7c3aed;">Email Doğrulama</h2>
      <p>Hesabınızı doğrulamak için aşağıdaki butona tıklayın.</p>
      <div style="margin: 24px 0; text-align: center;">
        <a href="${verifyUrl}" style="background: #7c3aed; color: white; padding: 12px 32px; border-radius: 8px; text-decoration: none; font-weight: 600;">Emailimi Doğrula</a>
      </div>
      <p style="color: #6b7280; font-size: 13px;">Bu linki kopyalayıp tarayıcınıza yapıştırabilirsiniz:</p>
      <p style="color: #6b7280; font-size: 12px; word-break: break-all;">${verifyUrl}</p>
      <p style="color: #6b7280; font-size: 12px;">LiveDetector</p>
    </div>
  `);
}

export function buildSlowResponseEmailHtml(monitorName: string, monitorUrl: string, responseTime: number, threshold: number): string {
  return String(html`
    <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto;">
      <h2 style="color: #f59e0b;">Yavaş Yanıt Uyarısı</h2>
      <p><strong>${monitorName}</strong> sitesi normalden yavaş yanıt veriyor.</p>
      <table style="width: 100%; border-collapse: collapse; margin: 16px 0;">
        <tr><td style="padding: 8px; border: 1px solid #e5e7eb; font-weight: bold;">URL</td><td style="padding: 8px; border: 1px solid #e5e7eb;">${monitorUrl}</td></tr>
        <tr><td style="padding: 8px; border: 1px solid #e5e7eb; font-weight: bold;">Yanıt Süresi</td><td style="padding: 8px; border: 1px solid #e5e7eb;">${responseTime}ms</td></tr>
        <tr><td style="padding: 8px; border: 1px solid #e5e7eb; font-weight: bold;">Eşik Değeri</td><td style="padding: 8px; border: 1px solid #e5e7eb;">${threshold}ms</td></tr>
        <tr><td style="padding: 8px; border: 1px solid #e5e7eb; font-weight: bold;">Zaman</td><td style="padding: 8px; border: 1px solid #e5e7eb;">${mailTime()}</td></tr>
      </table>
      <p style="color: #6b7280; font-size: 12px;">LiveDetector</p>
    </div>
  `);
}
