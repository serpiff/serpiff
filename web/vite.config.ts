/// <reference types="vitest/config" />
import path from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { licensesPlugins } from './vite-plugin-licenses.ts'
import { pwaPlugin } from './vite-plugin-pwa.ts'

// Storybook loads this config too (and sets `STORYBOOK`); its build is not shipped,
// so it gets no license page.
const licenses = process.env.STORYBOOK
  ? { main: [], worker: [] }
  : licensesPlugins(import.meta.dirname)

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), ...(process.env.STORYBOOK ? [] : [pwaPlugin(import.meta.dirname)]), ...licenses.main],
  // The highlight worker bundles shiki; its npm packages are shipped too.
  worker: { plugins: () => licenses.worker },
  server: {
    // `src/lib/legal.ts` imports the repository's `legal/*.md`, and `src/lib/changelogText.ts` its
    // `CHANGELOG.md` / `CHANGELOG-ja.md` (outside `web/`). A file can be listed on its own, so the
    // rest of the repository stays out of reach (`npm run storybook` listens on every interface).
    // The `?raw` spellings are listed too. The check runs in this dev server and Storybook's dev
    // (vitest skips it, and the build does not use `server.fs`): the transform looks the id up with
    // its query, and a file entry only matches the exact path. Without them the transform is
    // refused, the request falls through to static serving, and the raw `.md` comes back instead of a module.
    fs: {
      allow: [
        '.',
        '../legal',
        '../CHANGELOG.md',
        '../CHANGELOG-ja.md',
        '../CHANGELOG.md?raw',
        '../CHANGELOG-ja.md?raw',
      ],
    },
    proxy: {
      // `ws: true`: the terminal (`/api/sessions/:id/terminal`, docs/design.md
      // §27) is a WebSocket. `changeOrigin` stays unset on purpose: the
      // server checks that `Origin` is `http://` + `Host` (Cross-Site
      // WebSocket Hijacking), and the browser's own pair (`localhost:5173`
      // both) passes that as long as the proxy does not rewrite `Host`.
      // The `proxyRes` handler below is for plain HTTP responses only — an
      // upgraded connection never goes through it (http-proxy handles
      // `upgrade` in `proxy.ws`, which emits `open` / `proxyReqWs`, not
      // `proxyRes`), so `selfHandleResponse` does not touch it. SSE runs over
      // a plain HTTP response, not an upgraded connection.
      //
      // `selfHandleResponse` + the manual `writeHead`/`flushHeaders`/`pipe`
      // below replace the proxy's default response handling, which — for
      // `GET /api/sessions/:id/events` (an SSE stream whose first byte can
      // be minutes away, since serpiff only writes a keep-alive comment
      // every 15s absent a real event) — otherwise leaves the response
      // headers, and therefore the client's `EventSource` `onopen`, sitting
      // unflushed for just as long, even though the backend itself sends
      // them immediately. Flushing headers as soon as they arrive from the
      // backend (rather than waiting for the first `res.write`) fixes that
      // for every `/api` response, streaming or not.
      '/api': {
        target: 'http://localhost:3939',
        ws: true,
        selfHandleResponse: true,
        configure: (proxy) => {
          proxy.on('proxyRes', (proxyRes, _req, res) => {
            res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
            res.flushHeaders();
            proxyRes.pipe(res);
          });
        },
      },
    },
  },
  build: {
    outDir: 'dist',
    // `legal.html` is the second page (docs/design.md §22 「使用許諾契約書と
    // プライバシーポリシーへの同意」), served next to `index.html`.
    rollupOptions: {
      input: {
        main: path.resolve(import.meta.dirname, 'index.html'),
        legal: path.resolve(import.meta.dirname, 'legal.html'),
      },
    },
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'pwa/**/*.test.ts', 'scripts/**/*.test.ts'],
  },
})
