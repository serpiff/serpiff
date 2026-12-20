import { QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import type { ReactNode } from 'react';

import { LanguageBridge } from '../src/i18n/LanguageBridge';
import { createStoryQueryClient } from './queryClient';
import type { QuerySeed } from './queryClient';

// One client per story render root: `useState`'s initializer runs once, so a
// re-render (args, globals) never rebuilds the cache.
export function StoryQueryProvider({ seeds, stubbedFetch = false, children }: { seeds: readonly QuerySeed[]; stubbedFetch?: boolean | 'all'; children: ReactNode }) {
  const [client] = useState(() => createStoryQueryClient(seeds, stubbedFetch));
  return (
    <QueryClientProvider client={client}>
      <LanguageBridge />
      {children}
    </QueryClientProvider>
  );
}
