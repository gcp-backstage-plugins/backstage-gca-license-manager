import { useEffect, useRef } from 'react';

/**
 * A confirmation is an alert dialog, described by its consequences; the library's `Dialog` takes neither. The ref
 * returned goes on its body, `describedBy` is the id of the text that says what confirming does.
 */
export function useAlertDialog(describedBy: string) {
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const dialog = body.current?.closest('[role="dialog"]');
    dialog?.setAttribute('role', 'alertdialog');
    dialog?.setAttribute('aria-describedby', describedBy);
  }, [describedBy]);
  return body;
}
