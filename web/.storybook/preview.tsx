import type { Preview } from '@storybook/react-vite';

import '../src/index.css';
import '../src/lib/applyTheme';
import { primeEmojis, resetEmojisForTest } from '../src/api/emojis';
import { useAppStore } from '../src/store';
import { EMOJI_DICTIONARY } from './fixtures';
import { StoryQueryProvider } from './StoryQueryProvider';

const preview: Preview = {
  globalTypes: {
    theme: {
      description: 'Theme',
      toolbar: { icon: 'mirror', items: ['light', 'dark'], dynamicTitle: true },
    },
    // Issues #489 / #493: the diff palette (the store's `diffPalette`, which
    // `lib/applyTheme` mirrors onto `<html data-diff-palette>`).
    diffPalette: {
      description: 'Diff palette',
      toolbar: { icon: 'paintbrush', items: ['default', 'pd', 'tritan'], dynamicTitle: true },
    },
  },
  initialGlobals: { theme: 'light', diffPalette: 'default' },
  // docs/design.md §26: a QueryClient per story (see `queryClient.ts`).
  decorators: [
    (Story, context) => (
      // Keyed by story so switching stories never reuses the previous cache.
      <StoryQueryProvider key={context.id} seeds={context.parameters.queryData ?? []} stubbedFetch={context.parameters.stubbedFetch ?? false}>
        <Story />
      </StoryQueryProvider>
    ),
  ],
  // docs/design.md §26: the store is one module-level value shared by every
  // story on the page, so put it back to its initial state before each story;
  // each story's own `beforeEach` then sets only what it needs. The toolbar's
  // `theme` global is applied in the same `setState` (as the store's
  // `themePreference`, which `lib/applyTheme` mirrors onto `<html data-theme>`
  // and Shiki / Mermaid / themed SVGs follow too) so the theme never passes
  // through the initial 'system'; `diffPalette` likewise sets `diffPalette`.
  // `beforeEach` runs again when globals or args change, so a toolbar switch
  // is picked up. No decorator: setting the store while rendering would
  // update other components mid-render.
  beforeEach: ({ globals }) => {
    useAppStore.setState(
      {
        ...useAppStore.getInitialState(),
        themePreference: globals.theme === 'dark' ? 'dark' : 'light',
        diffPalette: globals.diffPalette === 'pd' || globals.diffPalette === 'tritan' ? globals.diffPalette : 'default',
      },
      true,
    );
    // The emoji completion's dictionary comes from here, never from `/api/emojis` (docs/design.md §26).
    primeEmojis(EMOJI_DICTIONARY);
    return () => resetEmojisForTest();
  },
};

export default preview;
