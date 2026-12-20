import { CallsIcon } from './CallsIcon';

interface Props {
  size?: number;
  className?: string;
  /** See `CallsIcon`'s `play`. */
  play?: boolean;
}

/**
 * A box under two upward arrows — "what calls this?" — for the sidebar's Callers panel header
 * (docs/design.md §14): `CallsIcon` flipped top to bottom, nothing else. The entrance plays
 * in the same order (trunk, bar, stubs, arrowheads), flipped along with the shapes.
 */
export function CallersIcon(props: Props) {
  return <CallsIcon {...props} flipped />;
}
