import { Alert, Button } from '@backstage/ui';
import type { ErrorText } from './format';

/** A read that failed: what it means, the error code and a retry. */
export function LoadError(props: {
  what: string;
  error: ErrorText;
  onRetry: () => void;
}) {
  const { what, error } = props;
  let text = `${what} could not be loaded (${error.code}): ${error.message}`;
  if (error.status === 401)
    text = `Your session has expired: sign in again, then retry (${error.code}).`;
  else if (error.status === 403)
    text = `You do not have permission to see ${what.toLowerCase()} (${
      error.code
    }).`;
  return (
    <Alert
      role="alert"
      status="danger"
      icon
      title={text}
      customActions={
        <Button size="small" variant="secondary" onPress={props.onRetry}>
          Retry
        </Button>
      }
    />
  );
}
