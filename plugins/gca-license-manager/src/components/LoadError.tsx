import { Alert, Button } from '@backstage/ui';
import { useEffect, useLayoutEffect, useRef } from 'react';
import type { ErrorText } from './format';

/**
 * A read that failed: what it means, the error code and a retry. `old`: an earlier answer is still shown below.
 * Retry keeps the focus while it reads; when the alert goes with it, what was around the alert takes the focus.
 */
export function LoadError(props: {
  what: string;
  error: ErrorText;
  onRetry: () => void;
  old?: boolean;
  retrying?: boolean;
  /** The button that asked for this read is gone, as a button of the pages: Retry takes the focus. */
  takeFocus?: boolean;
}) {
  const { what, error, takeFocus } = props;
  let text = `${what} could not be loaded (${error.code}): ${error.message}`;
  // Also a 401: the signed-in person has no usable e-mail in the catalog. The server's message names the field.
  if (
    error.status === 401 &&
    error.code === 'UNAUTHENTICATED' &&
    error.message.includes('spec.profile.email')
  )
    text = `${text}. Signing in again does not change this: whoever maintains the catalog has to correct spec.profile.email on your User entity.`;
  else if (error.status === 401)
    text = `Your session has expired: sign in again, then retry (${error.code}).`;
  else if (error.status === 403)
    text = `You do not have permission to see ${what.toLowerCase()} (${
      error.code
    }).`;
  if (props.old)
    text = `${
      text.endsWith('.') ? text : `${text}.`
    } What is shown below was read earlier.`;
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (takeFocus) box.current?.querySelector('button')?.focus();
  }, [takeFocus]);
  useLayoutEffect(() => {
    const node = box.current!;
    const around = node.parentElement!;
    return () => {
      if (!node.contains(document.activeElement)) return;
      // Once the alert is gone, and what replaces it is there.
      setTimeout(() => {
        if (document.activeElement !== document.body) return;
        if (!around.hasAttribute('tabindex'))
          around.setAttribute('tabindex', '-1');
        around.focus();
      });
    };
  }, []);
  return (
    <div ref={box}>
      <Alert
        role="alert"
        status="danger"
        icon
        title={text}
        customActions={
          // Not disabled nor "pending" while it reads: it keeps the focus it has.
          <Button size="small" variant="secondary" onPress={props.onRetry}>
            {props.retrying ? 'Retrying…' : 'Retry'}
          </Button>
        }
      />
    </div>
  );
}
