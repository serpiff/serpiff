// Where a dialog or a menu that must leave its place in the page (the left rail is its own stacking context and scrolls) is
// drawn: `main.tsx` puts `#modal-portal-root` inside the page's root, after the consent gate and before the app's
// dialogs and `ConfirmDialog`. The front dialog is the last `aria-modal` in the DOM (docs/design.md §48), so a
// portal to `document.body` would put it after those and in front of them, whatever their layer. Where the page
// has no such element (Storybook, a test) it is `document.body`.

export const MODAL_PORTAL_ROOT_ID = 'modal-portal-root';

export function modalPortalRoot(): HTMLElement {
  return document.getElementById(MODAL_PORTAL_ROOT_ID) ?? document.body;
}
