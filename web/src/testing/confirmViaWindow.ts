// For a test that does not mount `ConfirmDialog`: `confirmAction` asks in the page's own dialog (docs/design.md §48),
// so it is answered by the `window.confirm` stub the test sets instead. Used inside `vi.mock` (which is hoisted, so the
// helper is imported there):
//
//   vi.mock('../../lib/tauri', async (importOriginal) =>
//     (await import('../../testing/confirmViaWindow')).confirmViaWindow(await importOriginal<typeof import('../../lib/tauri')>()),
//   );

/** `tauri` (the real module) with `confirmAction` answered by `window.confirm`. */
export function confirmViaWindow<T extends { confirmAction: (message: string) => Promise<boolean> }>(tauri: T): T {
  return { ...tauri, confirmAction: (message: string) => Promise.resolve(window.confirm(message)) };
}
