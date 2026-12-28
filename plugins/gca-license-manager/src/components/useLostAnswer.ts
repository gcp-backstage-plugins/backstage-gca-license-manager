/**
 * A call that may have changed something, and no answer that tells (`changedNothing`): the dialog stays with what was
 * entered, says that the outcome is not known, and reads again to find it out.
 */
import { useEffect, useRef, useState } from 'react';
import type { ErrorText } from './format';

export interface Lost {
  failure: ErrorText;
  /** Where the read that follows stands: `waiting`, there is still something to do. */
  found: 'reading' | 'waiting' | 'failed';
  /** `false`: the call was never made, the read before it failed. */
  sent: boolean;
}

export function useLostAnswer(options: {
  /** Reads again: whether there is still something to do. */
  stillToDo: () => Promise<boolean>;
  /** There is nothing left to do, or the dialog was left: the page tells the rest. */
  settled: (lost: Lost) => void;
}) {
  const [lost, setLost] = useState<Lost>();
  const latest = useRef(options);
  latest.current = options;
  // Each read has its token: one that a new attempt or a closed dialog left behind touches nothing any more.
  const token = useRef(0);
  /** A call whose outcome nobody was told yet. */
  const untold = useRef<Lost>();
  const forget = () => {
    token.current += 1;
    untold.current = undefined;
    setLost(undefined);
  };
  const settle = (what: Lost) => {
    token.current += 1;
    untold.current = undefined;
    latest.current.settled(what);
  };
  // The view left with its dialog, not by a button of the dialog: the page is told now.
  useEffect(
    () => () => {
      if (untold.current) settle(untold.current);
    },
    // Reads only refs when the view is left.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const look = async (failure: ErrorText, sent = true) => {
    token.current += 1;
    const mine = token.current;
    untold.current = sent ? { failure, sent, found: 'reading' } : undefined;
    setLost({ failure, sent, found: 'reading' });
    let still: boolean;
    try {
      still = await latest.current.stillToDo();
    } catch {
      if (mine === token.current) setLost({ failure, sent, found: 'failed' });
      return;
    }
    if (mine !== token.current) return;
    if (!still) settle({ failure, sent, found: 'waiting' });
    // Never sent, and read now: the dialog is as if it had been read at once.
    else setLost(sent ? { failure, sent, found: 'waiting' } : undefined);
  };
  return { lost, look, forget };
}

/** What the dialog says; `decision`: of an escalated request, else of an action on a request of a list. */
export function lostText(lost: Lost, kind: 'decision' | 'action'): string {
  const { code } = lost.failure;
  if (!lost.sent)
    return `The request could not be read (${code}): nothing was sent. What you entered is kept.`;
  const unknown =
    kind === 'decision'
      ? `We do not know whether your decision was taken (${code}).`
      : `We do not know whether it was done (${code}).`;
  const found = {
    reading: 'It is being read again.',
    failed: 'It could not be read again: read it again before you confirm.',
    waiting:
      kind === 'decision'
        ? 'Read again: it is still waiting for a decision. A slow server may still record yours; deciding again is safe, only one decision is kept.'
        : 'Read again: it is still waiting. A slow server may still record your action: look before you do it again.',
  }[lost.found];
  return `${unknown} ${found} What you entered is kept.`;
}
