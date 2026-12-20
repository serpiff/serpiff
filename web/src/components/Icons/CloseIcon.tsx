interface Props {
  size?: number;
}

/**
 * A stroked "×" — M4 "Markdown" k3 stage b (#37, docs/design.md §19 "レンダー
 * 差分" "コメント"): the rendered diff's comment popover's own close button.
 * Same reasoning as `PlusIcon`'s own doc comment (a literal `×` character
 * doesn't optically center at this size the way a drawn cross does), drawn
 * as two crossing strokes rather than reusing `PlusIcon` rotated 45° so the
 * stroke length/weight can be tuned for an "x" shape on its own terms.
 */
export function CloseIcon({ size = 10 }: Props) {
  return (
    <svg viewBox="0 0 10 10" width={size} height={size} aria-hidden="true" focusable="false">
      <path
        d="M2 2l6 6M8 2l-6 6"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    </svg>
  );
}
