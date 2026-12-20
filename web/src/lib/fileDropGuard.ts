// A file dropped outside the chat must not take the page to that file (docs/design.md §63 "画面").
// Installed once at the start (`main.tsx`), so it holds on every screen, chat or not. Only a drag
// that carries files is stopped: other drags inside the app are left alone.

function carriesFiles(e: DragEvent): boolean {
  return e.dataTransfer?.types.includes('Files') === true;
}

export function installFileDropGuard(target: Window = window): () => void {
  const stop = (e: DragEvent) => {
    if (!carriesFiles(e)) return;
    // The chat's own handler runs first (React listens below the window) and has said "copy": a
    // drag nobody took shows no "you can drop here" cursor.
    if (e.type === 'dragover' && !e.defaultPrevented && e.dataTransfer !== null) e.dataTransfer.dropEffect = 'none';
    e.preventDefault();
  };
  target.addEventListener('dragover', stop);
  target.addEventListener('drop', stop);
  return () => {
    target.removeEventListener('dragover', stop);
    target.removeEventListener('drop', stop);
  };
}
