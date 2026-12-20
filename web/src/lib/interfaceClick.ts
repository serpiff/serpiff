// What a Ctrl/Cmd+click on a call through an interface does: it opens the implementation instead
// of the interface member's signature (docs/design.md §10 「interface 越しの呼び出しでは Cmd+クリックで実装を開く」,
// Issue #1315). The pure rules live here, shared by the diff (`SplitDiff`), a peek card
// (`PeekPanel`) and the full-file pane (`useFullFileLsp`) like `definitionStep` is; each caller
// keeps its own state (which query is asked now) and what opening a target does.

import type { CallMark, DeclRef, LspDefinitionResponse } from '../api/types';
import type { T } from '../i18n';
import { definitionStep } from './peekOutcome';
import type { DefinitionStep } from './peekOutcome';

/** Whether a Cmd+click's `definition` step should go on to ask `implementation` at the same
 * position: it came to one target that is a member of a type (`narrowed`, an interface's method
 * among them) in the repository. `many` / `flash` / `drop` / the rest stay as they are. */
export function shouldProbeImplementation(step: DefinitionStep): step is { kind: 'target'; target: DeclRef } {
  return step.kind === 'target' && step.target.narrowed && step.target.in_repo;
}

/** Whether the clicked word (`charStart`, Unicode scalars like `IdentAt.charStart`) sits on a call
 * mark that sums up implementations (docs/design.md §72 「interface 越しの呼び出しの実装の印」). A ring
 * (`kind` is not `changed`, also one with no changed implementation) does not count: it is a position with
 * no mark as far as the click goes (docs/design.md §72 「変わっていない呼び先の二重丸」). */
export function onImplementationsMark(marks: readonly CallMark[] | undefined, charStart: number): boolean {
  return !!marks?.some((m) => m.kind === 'changed' && m.implementations !== undefined && m.start <= charStart && charStart < m.end);
}

/** What the caller does after one look at the implementation probe's query. */
export type ImplementationProbeStep =
  /** Still in flight (nothing to read yet): leave the click pending. */
  | { kind: 'idle' }
  /** A newer click superseded this one: drop it without a word. */
  | { kind: 'drop' }
  /** Switch to the implementation: act on `step` exactly as a Cmd+Option+click would. */
  | { kind: 'switch'; step: { kind: 'target'; target: DeclRef } | { kind: 'many'; candidates: DeclRef[] } }
  /** Not switching: go on with the definition, silently (open `definition` when the caller has it,
   * else ask `definition` now). */
  | { kind: 'fallback' };

export function implementationProbeStep(input: {
  language: string;
  /** The probe query's error (any: not ready, failed, unsupported), `null` / `undefined` if none. */
  error: unknown;
  data: LspDefinitionResponse | undefined;
  /** Whether the query is fetching: no old answer is read while the question is being asked again
   * (`useDefinition` already makes a cached EMPTY implementation answer pending; this is the guard). */
  fetching: boolean;
  /** Whether this click is still the newest one (`isLatestDefinitionClick`). */
  latest: boolean;
  /** The `definition` step's own target, `null` where there is none (a position with a mark). */
  definition: DeclRef | null;
  visible: (target: DeclRef) => boolean;
  isClickSite: (target: DeclRef) => boolean;
  t: T;
}): ImplementationProbeStep {
  if (!input.latest) return { kind: 'drop' };
  if (input.error !== null && input.error !== undefined) return { kind: 'fallback' };
  if (!input.data || input.fetching) return { kind: 'idle' };
  const def = input.definition;
  const same = (t: DeclRef) => def !== null && t.path === def.path && t.start_line === def.start_line && t.end_line === def.end_line;
  // Another interface's method, the definition's own target and what is outside the repository
  // are not an implementation to switch to; one left is enough.
  if (!input.data.targets.some((t) => t.in_repo && !t.narrowed && !same(t))) return { kind: 'fallback' };
  // The whole answer goes through the same narrowing as a Cmd+Option+click.
  const step = definitionStep({
    kind: 'implementation',
    language: input.language,
    error: null,
    data: input.data,
    latest: true,
    expired: false,
    sawNotReady: false,
    visible: input.visible,
    isClickSite: input.isClickSite,
    t: input.t,
  });
  if (step.kind === 'many') return { kind: 'switch', step };
  if (step.kind === 'target' && step.target.in_repo) return { kind: 'switch', step };
  return { kind: 'fallback' };
}
