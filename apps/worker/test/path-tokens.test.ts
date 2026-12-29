import assert from 'node:assert/strict';
import { it } from 'node:test';
import { hidePathTokens } from '../src/lib/path-tokens.ts';

it('hides heartbeat and unsubscribe tokens and leaves every other address as it is', () => {
  const api = 'https://api.livedetector.softween.com/api';
  const cases = [
    ['/heartbeat/ping/secret', '/heartbeat/ping/[Filtered]'],
    ['/heartbeat/ping/secret/fail?try=2', '/heartbeat/ping/[Filtered]/fail?try=2'],
    ['/status-page/unsubscribe/secret', '/status-page/unsubscribe/[Filtered]'],
    ['/monitors/42/ping', '/monitors/42/ping'],
    ['/auth/login', '/auth/login'],
  ];
  for (const [path, expected] of cases) {
    assert.deepEqual(
      hidePathTokens({ 'url.full': api + path, 'url.path': path, 'sentry.segment.name': `POST ${path}`, 'http.response.status_code': 200 }),
      { 'url.full': api + expected, 'url.path': expected, 'sentry.segment.name': `POST ${expected}`, 'http.response.status_code': 200 },
    );
  }
});
