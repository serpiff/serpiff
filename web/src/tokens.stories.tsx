import type { Meta, StoryObj } from '@storybook/react-vite';
import type { CSSProperties } from 'react';

import css from './index.css?raw';
import { useAppStore } from './store';

// docs/design.md §26: the colour tokens of `index.css`'s `:root` block (the
// light definitions), listed from the file itself so a variable added there
// shows up here. Values are read from the live document, so they follow the
// theme toolbar.

/** `index.css`'s comments are free-form, not a fixed §N heading per group, so
 * the groups are decided by name prefix (first match wins). */
const GROUPS: Array<{ title: string; test: (name: string) => boolean }> = [
  {
    title: '面と枠',
    test: (n) => /^--(bg|panel-bg|input-bg|border|decl-range|track-bg|hover-bg|selected-bg)$/.test(n),
  },
  { title: '文字', test: (n) => n.startsWith('--text') },
  { title: 'アクセント', test: (n) => n === '--accent' || n === '--accent-on-tint' || n === '--ai' || n.startsWith('--peek-') },
  { title: '変更状態', test: (n) => /^--(added|removed|modified|changed|stories-toggle-on-bg)$/.test(n) },
  { title: '状態トーン', test: (n) => /^--(ok|warn|danger|info)(-bg)?$/.test(n) },
  { title: '差分の背景', test: (n) => n.startsWith('--diff-') || n.startsWith('--check-') },
  { title: '検索', test: (n) => n.startsWith('--search-') },
  { title: 'フォント', test: (n) => n.startsWith('--font-') },
];
const OTHER = 'その他';

function rootTokenNames(source: string): string[] {
  const start = source.indexOf(':root {');
  const end = source.indexOf('\n}', start);
  if (start === -1 || end === -1) throw new Error('tokens.stories: no `:root {` block found in index.css');
  const block = source.slice(start, end).replace(/\/\*[\s\S]*?\*\//g, '');
  const names = [...block.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]);
  if (names.length === 0) throw new Error('tokens.stories: no custom properties found in the `:root` block');
  return names;
}

function groupTokens(names: string[]): Array<{ title: string; names: string[] }> {
  const titles = [...GROUPS.map((g) => g.title), OTHER];
  const buckets = new Map(titles.map((t) => [t, [] as string[]]));
  for (const name of names) {
    const group = GROUPS.find((g) => g.test(name));
    buckets.get(group?.title ?? OTHER)?.push(name);
  }
  return titles.map((title) => ({ title, names: buckets.get(title) ?? [] })).filter((g) => g.names.length > 0);
}

const GROUPED = groupTokens(rootTokenNames(css));

function Swatch({ name, value }: { name: string; value: string }) {
  if (name.startsWith('--font-')) {
    return <span style={{ width: 88, flex: 'none', fontFamily: value, fontSize: 14 }}>Aa 0123</span>;
  }
  return <span style={swatchStyle(name, value)} />;
}

function swatchStyle(name: string, value: string): CSSProperties {
  const base: CSSProperties = {
    width: 44,
    height: 28,
    borderRadius: 4,
    border: '1px solid var(--border)',
    flex: 'none',
  };
  if (value !== '' && CSS.supports('color', value)) return { ...base, background: value };
  if (name.includes('shadow')) return { ...base, boxShadow: value };
  return { ...base, border: '1px dashed var(--border)' };
}

function Colors() {
  // Re-render when the theme or the diff palette changes; the values themselves come from the document.
  useAppStore((s) => s.themePreference);
  useAppStore((s) => s.diffPalette);
  const style = getComputedStyle(document.documentElement);
  return (
    <div style={{ padding: 16, color: 'var(--text)', background: 'var(--bg)', fontFamily: 'var(--font-sans)' }}>
      {GROUPED.map((group) => (
        <section key={group.title} style={{ marginBottom: 24 }}>
          <h2 style={{ fontSize: 15, margin: '0 0 8px' }}>{group.title}</h2>
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fill, minmax(340px, 1fr))',
              gap: '6px 16px',
            }}
          >
            {group.names.map((name) => {
              const value = style.getPropertyValue(name).trim();
              return (
                <div key={name} style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                  <Swatch name={name} value={value} />
                  <code style={{ fontFamily: 'var(--font-mono)', fontSize: 12, whiteSpace: 'nowrap' }}>{name}</code>
                  <span
                    style={{
                      fontFamily: 'var(--font-mono)',
                      fontSize: 12,
                      color: 'var(--text-muted)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                    title={value}
                  >
                    {value}
                  </span>
                </div>
              );
            })}
          </div>
        </section>
      ))}
    </div>
  );
}

const meta = {
  title: 'Tokens/Colors',
  component: Colors,
  parameters: { layout: 'fullscreen' },
} satisfies Meta<typeof Colors>;

export default meta;
type Story = StoryObj<typeof meta>;

export const All: Story = {};
