import * as Sentry from '@sentry/react';

export function initSentry() {
  const dsn = import.meta.env.VITE_SENTRY_DSN;
  if (!dsn) return;

  Sentry.init({
    dsn,
    environment: import.meta.env.MODE,
    release: 'softween-live-detector-web@0.0.1',
    tracesSampleRate: 0.5,
    // Sentry 11 sends IP addresses, cookies and request bodies unless each is turned off
    dataCollection: { userInfo: false, cookies: false, httpBodies: [] },
    integrations: [
      Sentry.browserTracingIntegration(),
      Sentry.replayIntegration({
        maskAllText: false,
        blockAllMedia: false,
      }),
    ],
    replaysSessionSampleRate: 0,
    replaysOnErrorSampleRate: 0.1,
  });
}
