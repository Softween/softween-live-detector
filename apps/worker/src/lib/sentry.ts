import {
  withSentry,
  captureException as sentryCaptureException,
  captureMessage as sentryCaptureMessage,
} from '@sentry/cloudflare';
import type { ErrorEvent, SeverityLevel, CloudflareOptions } from '@sentry/cloudflare';
import type { Env } from '../env';
import { hidePathTokens } from './path-tokens';

// headers whose name contains one of these can hold the visitor's address or user name
const IP_HEADERS = ['forwarded', '-ip', 'remote-', 'via', '-user'];

function sentryOptions(env: Env): CloudflareOptions {
  return {
    dsn: env.SENTRY_DSN,
    environment: env.ENVIRONMENT ?? 'development',
    release: `softween-live-detector@${env.SENTRY_RELEASE ?? 'unknown'}`,
    tracesSampleRate: 0.5,
    // Sentry 11 sends IP addresses, cookies, request bodies and query values unless each is turned off
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: { request: { deny: IP_HEADERS }, response: { deny: IP_HEADERS } },
      httpBodies: [],
      databaseQueryData: false,
      queues: false,
    },
    ignoreSpans: [
      // the KV keys of password reset and email verification hold the token itself
      { attributes: { 'db.system.name': 'cloudflare-kv' } },
      // the addresses we call hold customers' Telegram bot tokens, webhook paths and keys
      { attributes: { 'sentry.op': 'http.client' } },
    ],
    beforeBreadcrumb: (breadcrumb) => (breadcrumb.category === 'fetch' ? null : breadcrumb),
    beforeSendSpan: (span) => ({ ...span, attributes: hidePathTokens(span.attributes) }),
    beforeSend(event: ErrorEvent) {
      if (event.request?.headers) {
        delete event.request.headers['authorization'];
        delete event.request.headers['cookie'];
      }
      return event;
    },
  };
}

export function withSentryHandlers(handler: ExportedHandler<Env>): ExportedHandler<Env> {
  return withSentry(sentryOptions, handler);
}

export function captureException(
  err: unknown,
  extras?: Record<string, unknown>,
) {
  sentryCaptureException(err, extras ? { extra: extras } : undefined);
}

export function captureMessage(
  message: string,
  level: SeverityLevel = 'info',
) {
  sentryCaptureMessage(message, level);
}
