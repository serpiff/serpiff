import type { StorybookConfig } from '@storybook/react-vite';

// docs/design.md §26: stories sit next to their component (`X.stories.tsx`).
// `web/public` is served by Vite's own `publicDir`, so no `staticDirs` here.
const config: StorybookConfig = {
  framework: '@storybook/react-vite',
  stories: ['../src/**/*.stories.@(ts|tsx)'],
  core: { disableTelemetry: true },
};

export default config;
