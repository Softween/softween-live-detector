// Build time only: vite.config.ts writes this into index.html
import { renderToString } from 'react-dom/server';
import { StaticRouter } from 'react-router-dom';
import { createInstance } from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import Landing from './pages/Landing';
import tr from './i18n/tr.json';

/** The home page as its first visitor sees it, in the language the site starts in. */
export async function firstScreen(): Promise<string> {
  const i18n = createInstance();
  await i18n.use(initReactI18next).init({ lng: 'tr', resources: { tr: { translation: tr } }, interpolation: { escapeValue: false } });
  return renderToString(
    <StaticRouter location="/">
      <I18nextProvider i18n={i18n}>
        <Landing />
      </I18nextProvider>
    </StaticRouter>,
  );
}
