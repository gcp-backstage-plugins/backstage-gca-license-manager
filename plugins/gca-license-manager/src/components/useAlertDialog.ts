import { useEffect, useRef } from 'react';
import { READABLE_ERRORS } from './format';

/**
 * A confirmation is an alert dialog, described by its consequences; the library's `Dialog` takes neither. The ref
 * returned goes on its body, `describedBy` is the id of the text that says what confirming does. A dialog renders
 * outside the container of the page: its error texts get their darker red here.
 */
export function useAlertDialog(describedBy: string) {
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const dialog = body.current?.closest<HTMLElement>('[role="dialog"]');
    dialog?.setAttribute('role', 'alertdialog');
    dialog?.setAttribute('aria-describedby', describedBy);
    for (const [name, value] of Object.entries(READABLE_ERRORS))
      dialog?.style.setProperty(name, value);
  }, [describedBy]);
  return body;
}
