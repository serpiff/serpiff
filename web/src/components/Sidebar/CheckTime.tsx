// A check run's time (Issue #427, docs/design.md §29): the duration of a finished one, the elapsed
// time and `…` of a running one, redrawn every second. Shared by the Checks panel's rows and the
// detail dialog's header; the tick lives in this one small component, so the per-second re-render
// never reaches anything around it.

import { useEffect, useState } from 'react';

import type { CheckRunItem } from '../../api/types';
import { useT } from '../../i18n';
import { checkRunTime, isCheckRunning } from '../../lib/checks';

interface Props {
  item: CheckRunItem;
  /** False stops the per-second tick (a folded panel, §29 "区画"); true resumes and catches up at once. */
  active: boolean;
  className?: string;
}

function RunningTime({ item, active, className }: Props) {
  const t = useT();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const catchUp = setTimeout(() => setNow(Date.now()), 0);
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      clearTimeout(catchUp);
      clearInterval(timer);
    };
  }, [active]);
  return <span className={className}>{checkRunTime(item, now, t)}</span>;
}

/** Nothing when the run has no time to show (queued, unparsable). */
export function CheckTime({ item, active, className }: Props) {
  const t = useT();
  if (isCheckRunning(item)) return <RunningTime item={item} active={active} className={className} />;
  const text = checkRunTime(item, 0, t);
  return text ? <span className={className}>{text}</span> : null;
}
