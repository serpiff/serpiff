import { useMemo } from 'react';

import type { RenderedMarkdown } from '../../api/types';
import { useTheme } from '../../lib/theme';
import { Markdown } from './Markdown';

/**
 * A suggestion's (or the summary's) server-rendered HTML (`body_html` /
 * `html`, docs/design.md §24 "描画"), drawn with the same `<Markdown>` the
 * thread comments use so it looks like every other comment body. The HTML
 * already went through the suggestion-only sanitizer (no images, links shown
 * as `.suggestion-link` text; a Claude chat message, `render_chat`, docs/design.md
 * §47, is the exception: its http / https links arrive as `<a>`), so it is one `html`
 * segment — never a `code` segment, which would go through Shiki: a code
 * block here is the sanitizer's plain `<pre><code>`.
 */
export function SuggestionHtml({
  html,
  className,
  copyCodeBlocks = false,
}: {
  html: string;
  className?: string;
  /** A copy button on each code block (docs/design.md §47, Issue #1159); only chat bubbles and Question answers. */
  copyCodeBlocks?: boolean;
}) {
  const theme = useTheme();
  const rendered = useMemo<RenderedMarkdown>(() => ({ segments: [{ type: 'html', html }] }), [html]);
  return <Markdown rendered={rendered} theme={theme} className={className} copyCodeBlocks={copyCodeBlocks} />;
}
