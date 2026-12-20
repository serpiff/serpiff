// happy-dom has no layout, so the Files tree's virtualizer (docs/design.md §106) would see a scroll element of height 0 and draw no rows.
// This gives only that scroll element (`.list` of `FileTree.module.css`) a size; every other element keeps what it measured before.

import styles from '../components/FileTree/FileTree.module.css';

/** Makes the Files tree's scroll element 600 x 300. Returns what puts the old getters back (call it in `afterAll`). */
export function giveFilesTreeASize(): () => void {
  const proto = HTMLElement.prototype;
  const oldHeight = Object.getOwnPropertyDescriptor(proto, 'offsetHeight');
  const oldWidth = Object.getOwnPropertyDescriptor(proto, 'offsetWidth');
  const sized = (el: HTMLElement) => el.classList.contains(styles.list);
  const patch = (name: 'offsetHeight' | 'offsetWidth', old: PropertyDescriptor | undefined, size: number) =>
    Object.defineProperty(proto, name, {
      configurable: true,
      get(this: HTMLElement) {
        if (sized(this)) return size;
        return old?.get ? (old.get.call(this) as number) : 0;
      },
    });
  patch('offsetHeight', oldHeight, 600);
  patch('offsetWidth', oldWidth, 300);
  return () => {
    for (const [name, old] of [['offsetHeight', oldHeight], ['offsetWidth', oldWidth]] as const) {
      if (old) Object.defineProperty(proto, name, old);
      else delete (proto as unknown as Record<string, unknown>)[name];
    }
  };
}
