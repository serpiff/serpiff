// Which answer the service worker gives to a request (docs/design.md §90). Pure, so it is tested (`offlineDecision.test.ts`);
// `vite-plugin-pwa.ts` transpiles this file and puts it into `sw.js`, so it must not import anything.

/** The statuses `tailscale serve` answers with while serpiffd is down. */
const UNREACHABLE = [502, 503, 504];

/** `'network'`: let the network's answer through; `'offline'`: answer with the offline page. `mode` is the request's,
 * `pathname` the URL's, `status` the response's (`null` when the fetch failed). Only a page load (`navigate`) is ever
 * answered; a failed fetch always gets the offline page, but `/api/*` keeps its status: serpiffd itself answers 502-504 there. */
export function decideAnswer(mode: string, pathname: string, status: number | null): 'network' | 'offline' {
  if (mode !== 'navigate') return 'network';
  if (status === null) return 'offline';
  if (pathname.startsWith('/api/')) return 'network';
  return UNREACHABLE.includes(status) ? 'offline' : 'network';
}
