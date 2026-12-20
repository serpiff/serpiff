interface Props {
  size?: number;
  /** In viewBox units, not rendered px (the `10`-unit viewBox means a
   * rendered size other than 10 scales it — see `NewSessionForm`'s own use
   * for a worked example). Default `1.6` matches the mock this icon was
   * built for (`SplitDiff.tsx`'s 16px comment button) and keeps that call
   * site unchanged. */
  strokeWidth?: number;
}

/**
 * A stroked "+" — the commentable-row affordance's own glyph
 * (`SplitDiff.tsx`'s "+" button, docs/design.md §16 "行コメント" "「+」":
 * SVG の十字、文字の "+" は光学的に中央に来ないため) — a text glyph
 * doesn't optically center the same way a drawn cross does at this size, so
 * this button's own icon is an SVG like every other icon button rather than
 * a literal `+` character. Smaller viewBox/stroke than the header-bar icons
 * (10 units, 1.6 stroke, matching the mock exactly) since it sits inside a
 * 16px square button, not a 22px one.
 */
export function PlusIcon({ size = 10, strokeWidth = 1.6 }: Props) {
  return (
    <svg viewBox="0 0 10 10" width={size} height={size} aria-hidden="true" focusable="false">
      <path
        d="M5 1.5v7M1.5 5h7"
        fill="none"
        stroke="currentColor"
        strokeWidth={strokeWidth}
        strokeLinecap="round"
      />
    </svg>
  );
}
