import { render, screen } from '@testing-library/react';
import { LoadError } from './LoadError';

describe('a read refused with 401', () => {
  const shown = (code: string, message: string) => {
    render(
      <LoadError
        what="Your license status"
        error={{ code, message, status: 401 }}
        onRetry={() => {}}
      />,
    );
    return screen.getByRole('alert');
  };

  // The answer of the started backend: startedPlugin.test.ts.
  it('gives the cause, and what to do, to a person without a catalog e-mail', () => {
    const alert = shown(
      'UNAUTHENTICATED',
      'The signed-in user has no e-mail in the catalog (spec.profile.email)',
    );
    expect(alert).toHaveTextContent(
      'has no e-mail in the catalog (spec.profile.email). Signing in again does not change this: whoever maintains the catalog has to correct spec.profile.email on your User entity.',
    );
    expect(alert).not.toHaveTextContent('session has expired');
  });

  it.each([
    ['HTTP_401', 'request failed (401)'],
    ['UNAUTHENTICATED', 'Authentication required'],
  ])('says that the session has expired (%s)', (code, message) => {
    expect(shown(code, message)).toHaveTextContent(
      `Your session has expired: sign in again, then retry (${code}).`,
    );
  });
});
