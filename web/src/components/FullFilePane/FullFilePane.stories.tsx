import type { Meta, StoryObj } from '@storybook/react-vite';

import { ApiError } from '../../api/client';
import { keys } from '../../api/queries';
import type { SourceResponse } from '../../api/types';
import type { FullFileTarget } from '../../lib/fullFile';
import { useAppStore } from '../../store';
import { FullFilePane } from './FullFilePane';

const SESSION_ID = 1;
const PATH = 'internal/store/cache.go';

const GO_SOURCE = `package store

import (
	"sync"
	"time"
)

// Cache keeps recently read entries in memory.
type Cache struct {
	mu      sync.Mutex
	entries map[string]entry
	ttl     time.Duration
}

type entry struct {
	value   []byte
	expires time.Time
}

// NewCache returns an empty cache whose entries live for ttl.
func NewCache(ttl time.Duration) *Cache {
	return &Cache{entries: make(map[string]entry), ttl: ttl}
}

// Get returns the value stored under key, if it has not expired.
func (c *Cache) Get(key string) ([]byte, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.entries[key]
	if !ok || time.Now().After(e.expires) {
		delete(c.entries, key)
		return nil, false
	}
	return e.value, true
}

// Put stores value under key.
func (c *Cache) Put(key string, value []byte) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.entries[key] = entry{value: value, expires: time.Now().Add(c.ttl)}
}

// Len reports how many entries are stored, expired ones included.
func (c *Cache) Len() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.entries)
}
`;

const source = (over: Partial<SourceResponse> = {}): SourceResponse => ({
  path: PATH,
  text: GO_SOURCE,
  decls: null,
  unavailable: null,
  ...over,
});

/** Lands on `Get` (doc comment at 25, name at 26, closing brace at 35), as a Ctrl+Shift+click on a call of it outside the diff would. */
const TARGET: FullFileTarget = { path: PATH, line: 26, start: 25, end: 35, scope: null, nonce: 1 };

const meta = {
  title: 'FullFilePane/FullFilePane',
  component: FullFilePane,
  args: { sessionId: SESSION_ID, target: TARGET, width: 560, covered: false, onClose: () => undefined },
  argTypes: { sessionId: { control: false }, target: { control: false }, onClose: { control: false } },
  parameters: { layout: 'fullscreen', queryData: [[keys.source(SESSION_ID, PATH), source()]] },
  decorators: [
    (Story) => (
      <div style={{ display: 'flex', justifyContent: 'flex-end', height: 420 }}>
        <Story />
      </div>
    ),
  ],
  beforeEach: () => {
    useAppStore.setState({ fullFile: { entries: [TARGET], index: 0 }, fullFileNonce: 1 });
  },
} satisfies Meta<typeof FullFilePane>;

export default meta;
type Story = StoryObj<typeof meta>;

/** The file with line numbers and colours, landed near the top with the declaration lit for a
 * moment (replay by reloading the story). ‹ › are disabled: this is the only place. */
export const Default: Story = {};

/** Two earlier places and one later: ‹ and › both enabled. */
export const WithHistory: Story = {
  beforeEach: () => {
    const at = (path: string, line: number): FullFileTarget => ({ path, line, start: line, end: line, scope: null, nonce: line });
    useAppStore.setState({
      fullFile: { entries: [at('cmd/serve/main.go', 12), TARGET, at(PATH, 8)], index: 1 },
      fullFileNonce: 30,
    });
  },
};

/** Long lines do not wrap; the pane scrolls sideways with the line numbers staying put. */
export const LongLines: Story = {
  parameters: {
    queryData: [
      [
        keys.source(SESSION_ID, PATH),
        source({ text: GO_SOURCE.replace('// Put stores value under key.', `// Put stores value under key. ${'It also records when the entry expires, '.repeat(6)}`) }),
      ],
    ],
  },
};

export const Narrow: Story = { args: { width: 280 } };

export const TooLarge: Story = {
  parameters: { queryData: [[keys.source(SESSION_ID, PATH), source({ text: '', unavailable: 'too_large' })]] },
};
export const Binary: Story = {
  parameters: { queryData: [[keys.source(SESSION_ID, PATH), source({ text: '', unavailable: 'binary' })]] },
};
export const EmptyFile: Story = {
  parameters: { queryData: [[keys.source(SESSION_ID, PATH), source({ text: '' })]] },
};
export const Loading: Story = { parameters: { queryData: [] } };
export const LoadFailed: Story = {
  parameters: { queryData: [[keys.source(SESSION_ID, PATH), new ApiError(404, 'file not found: internal/store/cache.go')]] },
};
