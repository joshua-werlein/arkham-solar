import { useEffect, useRef } from 'react';

// Cloudflare Turnstile (AR-1). Renders nothing unless REACT_APP_TURNSTILE_SITE_KEY
// is set at build time, so existing behavior is unchanged until it is configured.
export const TURNSTILE_SITE_KEY = process.env.REACT_APP_TURNSTILE_SITE_KEY || '';

const SCRIPT_SRC = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
let scriptPromise;

function loadScript() {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  if (!scriptPromise) {
    scriptPromise = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = SCRIPT_SRC;
      s.async = true;
      s.defer = true;
      s.onload = () => resolve(window.turnstile);
      s.onerror = () => {
        scriptPromise = undefined;
        reject(new Error('turnstile load failed'));
      };
      document.head.appendChild(s);
    });
  }
  return scriptPromise;
}

// onToken receives a token string, or '' when it expires or errors.
// Change resetKey to force a fresh challenge (e.g. after a failed submit).
export default function Turnstile({ onToken, resetKey = 0, action }) {
  const container = useRef(null);
  const tokenCb = useRef(onToken);
  tokenCb.current = onToken;

  useEffect(() => {
    if (!TURNSTILE_SITE_KEY) return undefined;
    let widgetId;
    let cancelled = false;
    loadScript()
      .then(ts => {
        if (cancelled || !container.current || !ts) return;
        widgetId = ts.render(container.current, {
          sitekey: TURNSTILE_SITE_KEY,
          action,
          theme: 'auto',
          callback: t => tokenCb.current(t),
          'expired-callback': () => tokenCb.current(''),
          'error-callback': () => tokenCb.current(''),
        });
      })
      .catch(() => tokenCb.current(''));
    return () => {
      cancelled = true;
      if (widgetId !== undefined && window.turnstile) window.turnstile.remove(widgetId);
      tokenCb.current('');
    };
  }, [resetKey, action]);

  if (!TURNSTILE_SITE_KEY) return null;
  return <div ref={container} style={{ minHeight: 65 }} />;
}
