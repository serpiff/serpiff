import { useState } from 'react';

/** The two agreement boxes' state; both start on when the agreement is already recorded (the first-run guide's ② reached again).
 * `clear` turns both off, which `同意しない` does so a screen the user declined on never shows them agreeing. */
export function useAgreementBoxes(initial = false) {
  const [read, setRead] = useState(initial);
  const [transfer, setTransfer] = useState(initial);
  const clear = () => {
    setRead(false);
    setTransfer(false);
  };
  return { read, transfer, setRead, setTransfer, both: read && transfer, clear };
}

export type AgreementBoxes = ReturnType<typeof useAgreementBoxes>;
