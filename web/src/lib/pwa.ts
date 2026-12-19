// The PWA's client side (docs/design.md §90): whether the page runs from the home screen, whether it is on iOS (where
// "Add to Home Screen" is the only way in), and the service worker's registration.
import { isApp } from './tauri';

/** `localStorage` key of the reader having closed the iOS "add to the home screen" band. */
export const PWA_INSTALL_DISMISSED_KEY = 'serpiff-pwa-install-dismissed';

/** `localStorage` key `offline.html` reads for its language (written by `i18n/LanguageBridge`). */
export const LAST_LANGUAGE_KEY = 'serpiff-last-language';

interface IosEnv {
  userAgent: string;
  maxTouchPoints: number;
}

function currentEnv(): IosEnv {
  return { userAgent: navigator.userAgent, maxTouchPoints: navigator.maxTouchPoints };
}

/** Whether the page was opened from the home screen (or an installed PWA window). */
export function isStandalone(
  matchMedia: (query: string) => { matches: boolean } = (q) => window.matchMedia(q),
  nav: { standalone?: boolean } = navigator as { standalone?: boolean },
): boolean {
  return matchMedia('(display-mode: standalone)').matches || nav.standalone === true;
}

/** iPhone / iPad / iPod. iPadOS's Safari names itself a Mac, so a Mac with a touch screen counts too (no Mac has one). */
export function isIos({ userAgent, maxTouchPoints }: IosEnv = currentEnv()): boolean {
  if (/iPhone|iPad|iPod/.test(userAgent)) return true;
  return /Macintosh/.test(userAgent) && maxTouchPoints > 1;
}

/** iOS, in a tab: not from the home screen. Where the "add to the home screen" band is shown. */
export function isIosTab(env: IosEnv = currentEnv(), standalone: boolean = isStandalone()): boolean {
  return isIos(env) && !standalone;
}

/** Registers `/sw.js`: not in the app (`isApp()`, whose origin changes at every launch) nor the dev server. A failure is
 * only logged: the page works without it. Call after the token is captured, which `isApp()` needs. */
export function registerServiceWorker(): void {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator) || isApp()) return;
  const register = () => {
    navigator.serviceWorker.register('/sw.js').catch((error: unknown) => {
      console.warn('serpiff: service worker registration failed', error);
    });
  };
  // After the page has loaded, so the worker's install does not compete with it.
  if (document.readyState === 'complete') register();
  else window.addEventListener('load', register, { once: true });
}
