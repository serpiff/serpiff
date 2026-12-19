import type { SetupRowGuidance } from './requiredRows';

/** Renders a `SetupRowGuidance`: `before`/`after` are plain text (never a
 * link — see `requiredRows.ts`), `command` (when present)
 * is the one piece wrapped in `<code>`. `tight`: no space around the
 * command or `after` (Japanese text, which has none next to English). */
export function Guidance({ guidance, tight = false }: { guidance: SetupRowGuidance; tight?: boolean }) {
  return (
    <>
      {guidance.before}
      {guidance.command !== undefined && (
        <>
          {!tight && ' '}
          <code>{guidance.command}</code>
        </>
      )}
      {guidance.after !== undefined && (
        <>
          {!tight && ' '}
          {guidance.after}
        </>
      )}
    </>
  );
}
