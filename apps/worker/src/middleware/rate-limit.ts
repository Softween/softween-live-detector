import { createMiddleware } from 'hono/factory';
import { DAY_SECONDS, networkOf, take, tooMany } from '../lib/limits';
import type { Env } from '../env';

export function rateLimiter(options: { maxRequests: number; windowSeconds: number; sendsMail?: boolean }) {
  return createMiddleware<{ Bindings: Env }>(async (c, next) => {
    const network = networkOf(c.req.header('CF-Connecting-IP') || 'unknown');
    const { allowed, storeFailed, retryAfter } = await take(
      c.env.DB,
      `rl:${c.req.path}:${options.windowSeconds}:${network}`,
      options.maxRequests,
      options.windowSeconds,
    );

    // Counter store unavailable: only a route that sends mail refuses
    if (!allowed && (!storeFailed || options.sendsMail)) {
      return tooMany(
        c,
        retryAfter,
        'Çok fazla istek gönderildi. Lütfen daha sonra tekrar deneyin.',
        'Too many requests. Please try again later.',
      );
    }

    await next();
  });
}

/** For every route that sends mail. With 20 a day no network can fill a daily total of MAIL_LIMITS by itself. */
export const mailRouteLimits = [
  rateLimiter({ maxRequests: 5, windowSeconds: 300, sendsMail: true }),
  rateLimiter({ maxRequests: 20, windowSeconds: DAY_SECONDS, sendsMail: true }),
];
