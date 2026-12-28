/**
 * Issue #179: an action, then a read that fails, or an answer that is lost: nothing the reader had is taken away, on
 * every page of the plugin.
 */
import { renderInTestApp, TestApiProvider } from '@backstage/test-utils';
import type { MeStatus } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { useNavigate } from 'react-router-dom';
import { GcaApiError, gcaLicenseManagerApiRef } from '../api';
import {
  adminApi,
  approval,
  approvalsPage,
  capabilities,
  code,
  codesPage,
  delayedEntry,
  delayedPage,
  entryState,
  waitingEntry,
  waitingPage,
} from './adminTestData';
import { CodesView } from './CodesView';
import { DelayedView } from './DelayedView';
import { LeftOutcomes } from './LeftOutcomes';
import { LoadError } from './LoadError';
import { AdminPage } from './AdminPage';
import { MyLicensePage } from './MyLicensePage';
import { RequestsView } from './RequestsView';
import { WaitingView } from './WaitingView';

jest.setTimeout(30_000);

const lost = () => new GcaApiError('NETWORK', 'Failed to fetch');
const EARLIER = 'What is shown below was read earlier.';

const show = (api: any, element: JSX.Element, path = '/') =>
  renderInTestApp(
    <TestApiProvider apis={[[gcaLicenseManagerApiRef, api]]}>
      {element}
    </TestApiProvider>,
    { routeEntries: [path] },
  );

/** Answers `value` once, then fails until `state.back`. */
function once<T>(value: T) {
  const state = { back: false };
  const read = jest.fn(async (..._: unknown[]) => {
    if (read.mock.calls.length > 1 && !state.back) throw lost();
    return value;
  });
  return { read, state };
}

const waiting = () => <WaitingView shadowMode={false} closeEmail />;
const REMOVE = 'Remove john.doe@example.com';
const dialog = () => screen.getByRole('alertdialog');

async function remove(reason = 'Left the team') {
  fireEvent.click(await screen.findByRole('button', { name: REMOVE }));
  fireEvent.change(within(dialog()).getByLabelText(/Reason for the removal/), {
    target: { value: reason },
  });
  fireEvent.click(
    within(dialog()).getByRole('button', { name: 'Remove from the list' }),
  );
}
const reason = () => within(dialog()).getByLabelText(/Reason for the removal/);

const removedByJane = entryState({
  state: 'CANCELLED',
  requestStatus: 'ABANDONED',
  closedBy: 'jane.doe@example.com',
  closeReason: 'Left the team',
});
const conflict = () =>
  new GcaApiError('CONFLICT', 'this request was already removed', 409);
const confirmRemove = () =>
  fireEvent.click(
    within(dialog()).getByRole('button', { name: 'Remove from the list' }),
  );
const lostOnce = () =>
  jest.fn().mockRejectedValueOnce(lost()).mockRejectedValue(conflict());
const delayed = () => <DelayedView shadowMode={false} closeEmail />;

const held = () => {
  let release!: () => void;
  const wait = new Promise<void>(resolve => {
    release = resolve;
  });
  return { wait, release: () => release() };
};

/** The back button of the browser. */
function BrowserBack() {
  const navigate = useNavigate();
  return (
    <button type="button" data-testid="back" onClick={() => navigate(-1)}>
      back
    </button>
  );
}

const requests = () => (
  <RequestsView
    durations={capabilities().durations}
    shadowMode={false}
    rejectionEmail
  />
);
const DETAIL = '/?view=admin&section=requests&request=7';

async function reject(text = 'Not this year') {
  fireEvent.click(await screen.findByRole('button', { name: 'Reject…' }));
  const field = within(dialog()).getByLabelText(/Reason for the rejection/);
  const confirm = within(dialog()).getByRole('button', {
    name: 'Reject the request',
  });
  await waitFor(() =>
    expect(confirm).not.toHaveAttribute('data-pending', 'true'),
  );
  fireEvent.change(field, { target: { value: text } });
  fireEvent.click(confirm);
  return field;
}

describe('a list, when the read after an action fails', () => {
  it('keeps the entries, told as read earlier, and the result, which has the focus', async () => {
    const { read } = once(waitingPage([waitingEntry()]));
    await show(adminApi({ listWaiting: read as any }), waiting());
    await remove();
    await waitFor(() => expect(document.body).toHaveTextContent(EARLIER));
    expect(screen.getByRole('listitem')).toBeInTheDocument();
    // Nothing is done on what may not be true anymore.
    expect(screen.getByRole('button', { name: REMOVE })).toBeDisabled();
    const outcome = screen.getByRole('status', {
      name: 'Outcome of the action',
    });
    await waitFor(() => expect(outcome).toHaveFocus());
    expect(outcome).toHaveTextContent('Removed from the waiting list.');
  });

  it('keeps the focus on Retry while it fails, then on the page', async () => {
    const { read, state } = once(waitingPage([waitingEntry()]));
    await show(adminApi({ listWaiting: read as any }), waiting());
    await remove();
    const retry = await screen.findByRole('button', { name: 'Retry' });
    await waitFor(() =>
      expect(
        screen.getByRole('status', { name: 'Outcome of the action' }),
      ).toHaveFocus(),
    );
    retry.focus();
    fireEvent.click(retry);
    await waitFor(() => expect(read).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(retry).toHaveTextContent('Retry'));
    expect(retry).toHaveFocus();
    state.back = true;
    fireEvent.click(retry);
    await waitFor(() => expect(retry).not.toBeInTheDocument());
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
    expect(screen.getByRole('button', { name: REMOVE })).toBeEnabled();
  });

  it('gives Retry the focus when another page cannot be read', async () => {
    const { read } = once({ ...waitingPage([waitingEntry()]), total: 30 });
    await show(adminApi({ listWaiting: read as any }), waiting());
    const next = await screen.findByRole('button', { name: 'Next page' });
    next.focus();
    fireEvent.click(next);
    const retry = await screen.findByRole('button', { name: 'Retry' });
    await waitFor(() => expect(retry).toHaveFocus());
    // Another question: the page before is not shown under it.
    expect(screen.queryByRole('listitem')).toBeNull();
  });
});

describe('a decision on an entry whose answer is lost', () => {
  const failing = (listWaiting: jest.Mock) =>
    adminApi({
      listWaiting: listWaiting as any,
      removeWaiting: jest.fn(async () => {
        throw lost();
      }),
    });

  it('keeps the dialog and the reason, and finds that the entry still waits', async () => {
    await show(
      failing(jest.fn(async () => waitingPage([waitingEntry()]))),
      waiting(),
    );
    await remove();
    const alert = await within(dialog()).findByRole('alert');
    await waitFor(() => expect(alert).toHaveTextContent('still waiting'));
    expect(alert).toHaveTextContent(
      'We do not know whether it was done (NETWORK).',
    );
    expect(reason()).toHaveValue('Left the team');
    await waitFor(() => expect(alert).toHaveFocus());
    // Left now, the page says it too.
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'We do not know whether it was done (NETWORK).',
    );
  });

  it('closes the dialog once the entry is found removed, and says by whom', async () => {
    let called = false;
    await show(
      adminApi({
        listWaiting: jest.fn(async () =>
          waitingPage(called ? [] : [waitingEntry()]),
        ),
        getWaiting: jest.fn(async () => removedByJane),
        removeWaiting: jest.fn(async () => {
          called = true;
          throw lost();
        }),
      }),
      waiting(),
    );
    await remove();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'We do not know whether it was done (NETWORK).',
    );
    expect(await screen.findByText('Nobody is waiting')).toBeInTheDocument();
  });

  it('keeps the reason while nothing can be read, and reads again on demand', async () => {
    const state = { back: false };
    const api = failing(jest.fn(async () => waitingPage([waitingEntry()])));
    api.getWaiting.mockImplementation(async () => {
      if (!state.back) throw lost();
      return entryState();
    });
    await show(api, waiting());
    await remove();
    const again = await within(dialog()).findByRole('button', {
      name: 'Read again',
    });
    expect(reason()).toHaveValue('Left the team');
    expect(dialog()).toHaveTextContent('could not be read again');
    expect(
      within(dialog()).getByRole('button', { name: 'Remove from the list' }),
    ).toBeDisabled();
    state.back = true;
    fireEvent.click(again);
    await waitFor(() => expect(dialog()).toHaveTextContent('still waiting'));
    expect(reason()).toHaveValue('Left the team');
    expect(api.removeWaiting).toHaveBeenCalledTimes(1);
  });
});

// The truth is the state of the entry, read by its id: never its presence on the page read.
describe('a lost answer, and the entry read by its id', () => {
  it('closes on an entry abandoned that stays listed', async () => {
    let called = false;
    await show(
      adminApi({
        listDelayed: jest.fn(async () =>
          delayedPage([
            delayedEntry(
              called ? { state: 'ABANDONED', waitingFor: null } : {},
            ),
          ]),
        ),
        getDelayed: jest.fn(async () =>
          entryState({
            state: called ? 'ABANDONED' : 'PENDING',
            requestStatus: 'ABANDONED',
            closedBy: 'jane.doe@example.com',
          }),
        ),
        abandonDelayed: jest.fn(async () => {
          called = true;
          throw lost();
        }),
      }),
      delayed(),
    );
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'Abandon john.doe@example.com',
      }),
    );
    fireEvent.change(within(dialog()).getByLabelText(/Reason for abandoning/), {
      target: { value: 'Stuck' },
    });
    fireEvent.click(
      within(dialog()).getByRole('button', { name: 'Abandon the request' }),
    );
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() =>
      expect(document.body).toHaveTextContent(
        'abandoned by jane.doe@example.com',
      ),
    );
  });

  it('keeps the dialog for an entry that moved off the page and is still open', async () => {
    let called = false;
    await show(
      adminApi({
        listWaiting: jest.fn(async () =>
          waitingPage(called ? [] : [waitingEntry()]),
        ),
        removeWaiting: jest.fn(async () => {
          called = true;
          throw lost();
        }),
      }),
      waiting(),
    );
    await remove();
    const alert = await within(dialog()).findByRole('alert');
    await waitFor(() => expect(alert).toHaveTextContent('still waiting'));
    expect(reason()).toHaveValue('Left the team');
  });

  it('says that a retry was recorded when the attempts moved', async () => {
    await show(
      adminApi({
        getDelayed: jest.fn(async () =>
          entryState({
            state: 'PENDING',
            requestStatus: 'BUFFERED',
            attempts: 3,
            lastAttemptAt: '2030-03-02T11:00:00.000Z',
          }),
        ),
        retryDelayed: jest.fn(async () => {
          throw lost();
        }),
      }),
      delayed(),
    );
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'Retry now john.doe@example.com',
      }),
    );
    fireEvent.click(
      within(dialog()).getByRole('button', { name: 'Retry the request' }),
    );
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() =>
      expect(document.body).toHaveTextContent('the attempt is recorded'),
    );
  });
});

describe('a CONFLICT after a lost answer', () => {
  it('says that a removal is already decided, and by whom', async () => {
    let reads = 0;
    await show(
      adminApi({
        getWaiting: jest.fn(async () =>
          ++reads > 1 ? removedByJane : entryState(),
        ),
        removeWaiting: lostOnce(),
      }),
      waiting(),
    );
    await remove();
    await waitFor(() => expect(dialog()).toHaveTextContent('still waiting'));
    confirmRemove();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('already decided');
    expect(alert).toHaveTextContent('removed by jane.doe@example.com');
    expect(alert).not.toHaveTextContent('Nothing was changed');
  });

  it('says it too when the dialog was left and opened again', async () => {
    let reads = 0;
    await show(
      adminApi({
        getWaiting: jest.fn(async () =>
          ++reads > 1 ? removedByJane : entryState(),
        ),
        removeWaiting: lostOnce(),
      }),
      waiting(),
    );
    await remove();
    await waitFor(() => expect(dialog()).toHaveTextContent('still waiting'));
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
    await remove();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() =>
      expect(document.body).toHaveTextContent('already decided'),
    );
  });

  it('says that a decision on a request is already taken, and by whom', async () => {
    let decided = false;
    await show(
      adminApi({
        getApproval: jest.fn(async () =>
          decided
            ? approval({
                status: 'REJECTED',
                decision: {
                  decision: 'REJECTED',
                  by: 'jane.doe@example.com',
                  at: '2030-03-03T09:00:00.000Z',
                  reason: 'Not this year',
                },
              })
            : approval(),
        ),
        rejectRequest: jest
          .fn()
          .mockRejectedValueOnce(lost())
          .mockImplementation(async () => {
            decided = true;
            throw conflict();
          }),
      }),
      requests(),
      DETAIL,
    );
    await reject();
    await waitFor(() => expect(dialog()).toHaveTextContent('still waiting'));
    fireEvent.click(
      within(dialog()).getByRole('button', { name: 'Reject the request' }),
    );
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    const alert = await screen.findByRole('alert');
    await waitFor(() => expect(alert).toHaveTextContent('already decided'));
    expect(alert).toHaveTextContent('Rejected by jane.doe@example.com');
    expect(alert).not.toHaveTextContent('was not taken');
  });
});

describe('a CONFLICT that says nothing of a lost answer', () => {
  it('stays a refusal when no answer was lost, whatever is recorded', async () => {
    await show(
      adminApi({
        getWaiting: jest.fn(async () => removedByJane),
        removeWaiting: jest.fn(async () => {
          throw conflict();
        }),
      }),
      waiting(),
    );
    await remove();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Nothing was changed (CONFLICT)',
    );
  });

  it.each([
    ['the entry is still open', false],
    ['the entry cannot be read', true],
  ])(
    'after a lost answer, says the server’s words and claims nothing while %s',
    async (_, unread) => {
      const api = adminApi({ removeWaiting: lostOnce() });
      await show(api, waiting());
      await remove();
      await waitFor(() => expect(dialog()).toHaveTextContent('still waiting'));
      if (unread)
        api.getWaiting.mockImplementation(async () => {
          throw lost();
        });
      confirmRemove();
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(
        'The server answered (CONFLICT): this request was already removed',
      );
      expect(alert).toHaveTextContent(
        'Whether your first try was done is not known.',
      );
      expect(alert).not.toHaveTextContent('Nothing was changed');
      expect(alert).not.toHaveTextContent('already decided');
    },
  );
});

describe('what a lost answer leaves behind', () => {
  it('tells a cancelled removal once, also to the rest of the page', async () => {
    await show(
      adminApi({
        removeWaiting: jest.fn(async () => {
          throw lost();
        }),
      }),
      <LeftOutcomes>
        <WaitingView shadowMode={false} closeEmail />
      </LeftOutcomes>,
    );
    await remove();
    await waitFor(() => expect(dialog()).toHaveTextContent('still waiting'));
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(
      screen.getAllByText(/We do not know whether it was done/),
    ).toHaveLength(1);
  });

  it('reads a cancelled decision once', async () => {
    const api = adminApi({
      rejectRequest: jest.fn(async () => {
        throw lost();
      }),
    });
    await show(api, requests(), DETAIL);
    await reject();
    await waitFor(() => expect(dialog()).toHaveTextContent('still waiting'));
    const before = api.getApproval.mock.calls.length;
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
    await screen.findByRole('button', { name: 'Reject…' });
    await act(async () => {});
    expect(api.getApproval).toHaveBeenCalledTimes(before + 1);
  });

  it.each([
    ['the attempts', { attempts: 3 }],
    ['the date of the last one', { lastAttemptAt: '2030-03-02T11:00:00.000Z' }],
  ])('sees a retry recorded by %s alone', async (_, moved) => {
    await show(
      adminApi({
        getDelayed: jest.fn(async () =>
          entryState({
            state: 'PENDING',
            requestStatus: 'BUFFERED',
            attempts: 2,
            lastAttemptAt: '2030-03-02T10:00:00.000Z',
            ...moved,
          }),
        ),
        retryDelayed: jest.fn(async () => {
          throw lost();
        }),
      }),
      delayed(),
    );
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'Retry now john.doe@example.com',
      }),
    );
    fireEvent.click(
      within(dialog()).getByRole('button', { name: 'Retry the request' }),
    );
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('keeps a CONFLICT a refusal while the request still waits', async () => {
    await show(
      adminApi({
        rejectRequest: jest
          .fn()
          .mockRejectedValueOnce(lost())
          .mockRejectedValue(conflict()),
      }),
      requests(),
      DETAIL,
    );
    await reject();
    await waitFor(() => expect(dialog()).toHaveTextContent('still waiting'));
    fireEvent.click(
      within(dialog()).getByRole('button', { name: 'Reject the request' }),
    );
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() =>
      expect(document.body).toHaveTextContent(
        'The server answered (CONFLICT): this request was already removed',
      ),
    );
    expect(document.body).toHaveTextContent(
      'Whether your first try was taken is not known.',
    );
    expect(document.body).not.toHaveTextContent('already decided');
  });

  it('says already decided when the dialog opened again finds it so', async () => {
    let decided = false;
    await show(
      adminApi({
        getApproval: jest.fn(async () =>
          decided ? approval({ status: 'REJECTED' }) : approval(),
        ),
        rejectRequest: jest.fn(async () => {
          throw lost();
        }),
      }),
      requests(),
      DETAIL,
    );
    await reject();
    await waitFor(() => expect(dialog()).toHaveTextContent('still waiting'));
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
    const again = await screen.findByRole('button', { name: 'Reject…' });
    decided = true;
    fireEvent.click(again);
    await waitFor(() =>
      expect(document.body).toHaveTextContent('already decided'),
    );
  });
});

describe('the read of a closed dialog', () => {
  it('touches nothing of the dialog opened since', async () => {
    const slow = held();
    let reads = 0;
    await show(
      adminApi({
        getWaiting: jest.fn(async () => {
          if (++reads === 1) await slow.wait;
          return removedByJane;
        }),
        removeWaiting: jest.fn(async () => {
          throw lost();
        }),
      }),
      waiting(),
    );
    await remove();
    await waitFor(() => expect(dialog()).toHaveTextContent('being read again'));
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
    fireEvent.click(await screen.findByRole('button', { name: REMOVE }));
    fireEvent.change(reason(), { target: { value: 'Typed anew' } });
    await act(async () => slow.release());
    expect(reason()).toHaveValue('Typed anew');
    expect(screen.queryByText(/We do not know whether it was done/)).toBeNull();
  });

  it('touches nothing of a decision dialog opened since', async () => {
    const slow = held();
    let reads = 0;
    await show(
      adminApi({
        getApproval: jest.fn(async () => {
          // The page, the dialog, then the read after the lost answer.
          if (++reads === 3) await slow.wait;
          return approval();
        }),
        rejectRequest: jest.fn(async () => {
          throw lost();
        }),
      }),
      requests(),
      DETAIL,
    );
    await reject();
    await waitFor(() => expect(dialog()).toHaveTextContent('being read again'));
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Reject…' }));
    const field = within(dialog()).getByLabelText(/Reason for the rejection/);
    fireEvent.change(field, { target: { value: 'Typed anew' } });
    await act(async () => slow.release());
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    expect(field).toHaveValue('Typed anew');
  });
});

describe('an escalated request', () => {
  it('keeps the dialog and the reason when the connection is lost, and says what it finds', async () => {
    const api = adminApi({
      rejectRequest: jest.fn(async () => {
        throw lost();
      }),
    });
    await show(api, requests(), DETAIL);
    const field = await reject();
    const alert = await within(dialog()).findByRole('alert');
    await waitFor(() => expect(alert).toHaveTextContent('still waiting'));
    expect(alert).toHaveTextContent(
      'We do not know whether your decision was taken (NETWORK).',
    );
    expect(field).toHaveValue('Not this year');
  });

  it('keeps a reason typed before the request could be read', async () => {
    let reads = 0;
    let fail!: () => void;
    await show(
      adminApi({
        getApproval: jest.fn(async () => {
          reads += 1;
          // The page reads it, then the dialog fails to, twice.
          if (reads === 1 || reads > 3) return approval();
          if (reads === 2)
            await new Promise<void>(resolve => {
              fail = resolve;
            });
          throw lost();
        }),
      }),
      requests(),
      DETAIL,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Reject…' }));
    const field = within(dialog()).getByLabelText(/Reason for the rejection/);
    fireEvent.change(field, { target: { value: 'Typed early' } });
    fail();
    const again = await within(dialog()).findByRole('button', {
      name: 'Read again',
    });
    expect(dialog()).toHaveTextContent('nothing was sent');
    expect(field).toHaveValue('Typed early');
    fireEvent.click(again);
    await waitFor(() =>
      expect(
        within(dialog()).getByRole('button', { name: 'Reject the request' }),
      ).toBeEnabled(),
    );
    expect(field).toHaveValue('Typed early');
  });

  it('keeps the request and the result when it cannot be read after a decision', async () => {
    let decided = false;
    await show(
      adminApi({
        getApproval: jest.fn(async () => {
          if (decided) throw lost();
          return approval();
        }),
        rejectRequest: jest.fn(async () => {
          decided = true;
          return approval({ status: 'REJECTED' });
        }),
      }),
      requests(),
      DETAIL,
    );
    await reject();
    await waitFor(() => expect(document.body).toHaveTextContent(EARLIER));
    expect(
      screen.getByRole('heading', { name: 'john.doe@example.com' }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reject…' })).toBeDisabled();
    const outcome = screen.getByRole('status', {
      name: 'Outcome of the decision',
    });
    expect(outcome).toHaveTextContent('Request rejected.');
    await waitFor(() => expect(outcome).toHaveFocus());
  });

  it('keeps the list when it cannot be read on the way back', async () => {
    const { read } = once(approvalsPage([approval()]));
    await show(
      adminApi({ listApprovals: read as any }),
      requests(),
      '/?view=admin&section=requests',
    );
    fireEvent.click(await screen.findByRole('button', { name: /^Open/ }));
    fireEvent.click(
      await screen.findByRole('button', { name: 'Back to the requests' }),
    );
    await waitFor(() => expect(document.body).toHaveTextContent(EARLIER));
    expect(screen.getByRole('listitem')).toBeInTheDocument();
  });
});

describe('the codes', () => {
  it('keeps the list and the result when it cannot be read after a removal', async () => {
    let removed = false;
    const base = adminApi();
    await show(
      adminApi({
        listCodes: jest.fn(async (...a: any[]) => {
          if (removed) throw lost();
          return (base.listCodes as any)(...a);
        }),
        removeCodes: jest.fn(async () => {
          removed = true;
          return {
            removed: [{ code: 'eng1', activeLicenses: 0, waitingRequests: 0 }],
            notFound: [],
          };
        }),
      }),
      <CodesView codeLabel="Job code" shadowMode={false} />,
    );
    fireEvent.click(
      await screen.findByRole('button', { name: 'Remove code eng1' }),
    );
    fireEvent.click(
      within(dialog()).getByRole('button', { name: /^Remove the code/ }),
    );
    await waitFor(() => expect(document.body).toHaveTextContent(EARLIER));
    expect(screen.getByRole('rowheader', { name: 'eng1' })).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Remove code eng1' }),
    ).toBeDisabled();
    expect(screen.getByText(/Code eng1 removed/)).toBeInTheDocument();
  });
});

const status = {
  email: 'jane.doe@example.com',
  state: 'DIRECTORY_KO',
  shadowMode: false,
  isAdmin: false,
  pool: {
    assigned: 7,
    total: 10,
    effectiveAvailable: 3,
    exhausted: false,
    nextPosition: 1,
  },
  steps: [],
  counts: { requests: 1, rejections: 0 },
  rejections: [],
  previousLicenses: [],
  lastFailure: null,
  request: {
    id: 5,
    status: 'DIRECTORY_KO',
    createdAt: '2030-03-10T08:00:00Z',
    durationCode: '1M',
    answers: {},
    trainingAck: false,
    dirReason: 'No eligibility code.',
    canEscalate: true,
  },
  form: {
    durations: [{ code: '1M', label: '1 month', days: 30 }],
    defaultDuration: '1M',
    questions: [],
    trainingRequired: false,
    codeLabel: 'Job code',
    renewalWindowDays: 30,
  },
  links: {},
} as unknown as MeStatus;

describe('My license', () => {
  it('keeps what was typed when the connection is lost, and says that the outcome is not known', async () => {
    const { read, state } = once(status);
    await show(
      {
        getStatus: read,
        escalate: jest.fn(async () => {
          throw lost();
        }),
      },
      <MyLicensePage />,
    );
    const field = await screen.findByRole('textbox', {
      name: /Justification/,
    });
    fireEvent.change(field, {
      target: { value: 'I need it for the migration' },
    });
    fireEvent.submit(field.closest('form')!);
    await waitFor(() => expect(document.body).toHaveTextContent(EARLIER));
    expect(document.body).toHaveTextContent(
      'We do not know whether your action was done (NETWORK).',
    );
    expect(field).toBeInTheDocument();
    expect(field).toHaveValue('I need it for the migration');
    const retry = screen.getByRole('button', { name: 'Retry' });
    retry.focus();
    state.back = true;
    fireEvent.click(retry);
    await waitFor(() => expect(retry).not.toBeInTheDocument());
    expect(field).toHaveValue('I need it for the migration');
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
  });

  it('disables the actions while the status cannot be read', async () => {
    const { read } = once(status);
    await show(
      {
        getStatus: read,
        escalate: jest.fn(async () => {
          throw lost();
        }),
      },
      <MyLicensePage />,
    );
    const field = await screen.findByRole('textbox', {
      name: /Justification/,
    });
    fireEvent.submit(field.closest('form')!);
    await waitFor(() => expect(document.body).toHaveTextContent(EARLIER));
    await waitFor(() => expect(field.closest('fieldset')).toBeDisabled());
  });

  it('forgets the lost answer once an action is answered', async () => {
    const api = {
      getStatus: jest.fn(async () => status),
      escalate: jest
        .fn()
        .mockRejectedValueOnce(lost())
        .mockResolvedValueOnce({ outcome: 'PENDING_ADMIN', message: 'Sent.' })
        .mockRejectedValue(new GcaApiError('CONFLICT', 'later refusal', 409)),
    };
    await show(api, <MyLicensePage />);
    const field = await screen.findByRole('textbox', {
      name: /Justification/,
    });
    const send = async (words: string) => {
      fireEvent.submit(field.closest('form')!);
      await waitFor(() => expect(document.body).toHaveTextContent(words));
    };
    await send('what is recorded now');
    await send('Sent.');
    await send('The action failed (CONFLICT): later refusal');
  });

  const conflicting = (
    getStatus: jest.Mock,
    message = 'this validation is too old',
  ) => ({
    getStatus,
    escalate: jest
      .fn()
      .mockRejectedValueOnce(lost())
      .mockRejectedValue(new GcaApiError('CONFLICT', message, 409)),
  });
  /** Sends the form, loses the answer, sends it again. */
  const sendTwice = async (api: ReturnType<typeof conflicting>) => {
    await show(api, <MyLicensePage />);
    const field = await screen.findByRole('textbox', {
      name: /Justification/,
    });
    fireEvent.submit(field.closest('form')!);
    await waitFor(() =>
      expect(document.body).toHaveTextContent('what is recorded now'),
    );
    fireEvent.submit(field.closest('form')!);
    await waitFor(() => expect(api.escalate).toHaveBeenCalledTimes(2));
  };
  const UNKNOWN = 'Whether your first try was recorded is not known.';

  it('says already recorded only when the status read shows a change', async () => {
    let sent = 0;
    const api = conflicting(
      jest.fn(async () =>
        sent > 1 ? { ...status, state: 'PENDING_ADMIN' as const } : status,
      ),
    );
    api.escalate.mockReset();
    api.escalate.mockImplementation(async () => {
      sent += 1;
      if (sent === 1) throw lost();
      throw new GcaApiError('CONFLICT', 'already escalated', 409);
    });
    await sendTwice(api);
    await waitFor(() =>
      expect(document.body).toHaveTextContent('This is already recorded'),
    );
    expect(document.body).not.toHaveTextContent('The action failed');
  });

  it('gives the server’s words when the status read shows nothing new', async () => {
    await sendTwice(conflicting(jest.fn(async () => status)));
    await waitFor(() =>
      expect(document.body).toHaveTextContent(
        'The server answered (CONFLICT): this validation is too old',
      ),
    );
    expect(document.body).toHaveTextContent(UNKNOWN);
    expect(document.body).not.toHaveTextContent('already recorded');
  });

  /** The status shows another request from the second read on; the reads of `failing` fail. */
  const changed = (failing: number[]) => {
    let reads = 0;
    return jest.fn(async () => {
      reads += 1;
      if (failing.includes(reads)) throw lost();
      return reads === 1
        ? status
        : ({
            ...status,
            request: { ...status.request!, id: 6 },
          } as MeStatus);
    });
  };

  it('compares with what was shown before the first unanswered try', async () => {
    const api = conflicting(changed([]));
    api.escalate
      .mockReset()
      .mockRejectedValueOnce(lost())
      .mockRejectedValueOnce(lost())
      .mockRejectedValue(new GcaApiError('CONFLICT', 'already sent', 409));
    await sendTwice(api);
    await waitFor(() =>
      expect(document.body).toHaveTextContent('what is recorded now'),
    );
    const field = screen.getByRole('textbox', { name: /Justification/ });
    fireEvent.submit(field.closest('form')!);
    await waitFor(() =>
      expect(document.body).toHaveTextContent('This is already recorded'),
    );
  });

  it('claims nothing from an earlier read when the one after the CONFLICT fails', async () => {
    await sendTwice(conflicting(changed([3])));
    await waitFor(() => expect(document.body).toHaveTextContent(UNKNOWN));
    await waitFor(() => expect(document.body).toHaveTextContent(EARLIER));
    expect(document.body).not.toHaveTextContent('already recorded');
  });

  it('claims nothing when the status cannot be read after the CONFLICT', async () => {
    let reads = 0;
    await sendTwice(
      conflicting(
        jest.fn(async () => {
          if (++reads > 2) throw lost();
          return status;
        }),
      ),
    );
    await waitFor(() => expect(document.body).toHaveTextContent(EARLIER));
    expect(document.body).toHaveTextContent(UNKNOWN);
    expect(document.body).not.toHaveTextContent('already recorded');
  });
});

describe('a CONFLICT on a request after a lost answer, without a read that shows it decided', () => {
  const holds = () =>
    new GcaApiError('CONFLICT', 'this person already holds a license', 409);
  const again = () =>
    fireEvent.click(
      within(dialog()).getByRole('button', { name: 'Reject the request' }),
    );

  it.each([
    ['the request still waits', 'waits'],
    ['the request cannot be read', 'fails'],
  ])('gives the server’s words while %s', async (_, then) => {
    let tries = 0;
    await show(
      adminApi({
        getApproval: jest.fn(async () => {
          if (tries > 1 && then === 'fails') throw lost();
          return approval();
        }),
        rejectRequest: jest.fn(async () => {
          if (++tries === 1) throw lost();
          throw holds();
        }),
      }),
      requests(),
      DETAIL,
    );
    await reject();
    await waitFor(() => expect(dialog()).toHaveTextContent('still waiting'));
    again();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() =>
      expect(document.body).toHaveTextContent(
        'The server answered (CONFLICT): this person already holds a license',
      ),
    );
    expect(document.body).toHaveTextContent(
      'Whether your first try was taken is not known.',
    );
    expect(document.body).not.toHaveTextContent('already decided');
  });
});

describe('a request the dialog read as decided', () => {
  it('is told as decided even when the page cannot read it after', async () => {
    let reads = 0;
    await show(
      adminApi({
        // The page, the dialog, the reads after the lost answer and the cancel, then the dialog that finds it decided.
        getApproval: jest.fn(async () => {
          reads += 1;
          if (reads > 5) throw lost();
          return reads === 5 ? approval({ status: 'REJECTED' }) : approval();
        }),
        rejectRequest: jest.fn(async () => {
          throw lost();
        }),
      }),
      requests(),
      DETAIL,
    );
    await reject();
    await waitFor(() => expect(dialog()).toHaveTextContent('still waiting'));
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Reject…' }));
    await waitFor(() =>
      expect(document.body).toHaveTextContent(
        'This request is already decided.',
      ),
    );
    expect(document.body).not.toHaveTextContent('The server answered');
  });
});

// The survivors of the review: each of these fails without its line.
describe('what stays on screen while Retry reads again', () => {
  /** Answers until the read of rank `fails`, which fails; the next ones wait. */
  const then = <T,>(value: T, fails = 2) => {
    const slow = held();
    let calls = 0;
    const read = jest.fn(async (..._: unknown[]) => {
      calls += 1;
      if (calls === fails) throw lost();
      if (calls > fails) await slow.wait;
      return value;
    });
    return read;
  };
  const retry = async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    await screen.findByRole('button', { name: 'Retrying…' });
  };

  it('keeps the entries of a list, and says the outcome is being read', async () => {
    const read = then(waitingPage([waitingEntry()]));
    await show(
      adminApi({
        listWaiting: read as any,
        removeWaiting: jest.fn(async () => {
          throw new GcaApiError('CONFLICT', 'already served', 409);
        }),
      }),
      waiting(),
    );
    await remove();
    await retry();
    expect(screen.getByRole('listitem')).toBeInTheDocument();
  });

  it('says that an unknown outcome is being read again', async () => {
    const read = then(waitingPage([waitingEntry()]));
    await show(
      adminApi({
        listWaiting: read as any,
        removeWaiting: jest.fn(async () => {
          throw lost();
        }),
      }),
      waiting(),
    );
    await remove();
    await waitFor(() => expect(dialog()).toHaveTextContent('still waiting'));
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
    await retry();
    expect(document.body).toHaveTextContent('It is being read again.');
  });

  it('keeps the request', async () => {
    // The page, the dialog, then the read after the decision.
    const read = then(approval(), 3);
    await show(
      adminApi({
        getApproval: read as any,
        rejectRequest: jest.fn(async () => approval({ status: 'REJECTED' })),
      }),
      requests(),
      DETAIL,
    );
    await reject();
    await retry();
    expect(
      screen.getByRole('heading', { name: 'john.doe@example.com' }),
    ).toBeInTheDocument();
    expect(
      screen.queryByText('Reading the request again…'),
    ).not.toBeInTheDocument();
  });

  it('keeps the list of requests', async () => {
    const read = then(approvalsPage([approval()]));
    await show(
      adminApi({ listApprovals: read as any }),
      requests(),
      '/?view=admin&section=requests',
    );
    fireEvent.click(await screen.findByRole('button', { name: /^Open/ }));
    fireEvent.click(
      await screen.findByRole('button', { name: 'Back to the requests' }),
    );
    await retry();
    expect(screen.getByRole('listitem')).toBeInTheDocument();
  });

  it('keeps the codes', async () => {
    // The page, the dialog, then the read after the removal.
    const read = then(codesPage([code('eng1')]), 3);
    await show(
      adminApi({
        listCodes: read as any,
        removeCodes: jest.fn(async () => ({
          removed: [{ code: 'eng1', activeLicenses: 0, waitingRequests: 0 }],
          notFound: [],
        })),
      }),
      <CodesView codeLabel="Job code" shadowMode={false} />,
    );
    fireEvent.click(
      await screen.findByRole('button', { name: 'Remove code eng1' }),
    );
    fireEvent.click(
      within(dialog()).getByRole('button', { name: /^Remove the code/ }),
    );
    await retry();
    expect(screen.getByRole('rowheader', { name: 'eng1' })).toBeInTheDocument();
  });
});

describe('another page that cannot be read gives Retry the focus', () => {
  const thenLost = <T,>(value: T) => {
    let calls = 0;
    return jest.fn(async (..._: unknown[]) => {
      if (++calls > 1) throw lost();
      return value;
    });
  };
  const next = async () => {
    const button = await screen.findByRole('button', { name: 'Next page' });
    button.focus();
    fireEvent.click(button);
    const retry = await screen.findByRole('button', { name: 'Retry' });
    await waitFor(() => expect(retry).toHaveFocus());
  };

  it('of the codes', async () => {
    await show(
      adminApi({
        listCodes: thenLost(codesPage([code('eng1')], { total: 60 })) as any,
      }),
      <CodesView codeLabel="Job code" shadowMode={false} />,
    );
    await next();
  });

  it('of the escalated requests', async () => {
    await show(
      adminApi({
        listApprovals: thenLost(
          approvalsPage([approval()], { total: 60 }),
        ) as any,
      }),
      requests(),
      '/?view=admin&section=requests',
    );
    await next();
  });
});

describe('the alert of a failed read', () => {
  const alert = (message: string, retrying = false) => (
    <LoadError
      what="The list"
      error={{ code: 'X', message }}
      old
      retrying={retrying}
      onRetry={() => {}}
    />
  );

  it.each([
    ['It failed', 'It failed. What is shown'],
    ['It failed.', 'It failed. What is shown'],
  ])('puts one full stop after "%s"', (message, words) => {
    render(alert(message));
    expect(screen.getByRole('alert')).toHaveTextContent(words);
    expect(screen.getByRole('alert')).not.toHaveTextContent('..');
  });

  it('moves no focus that it did not hold', async () => {
    const view = render(
      <div>
        {alert('x')}
        <p>after</p>
      </div>,
    );
    view.rerender(
      <div>
        <p>after</p>
      </div>,
    );
    await act(() => new Promise(resolve => setTimeout(resolve, 10)));
    expect(document.activeElement).toBe(document.body);
  });
});

describe('a dialog after a lost answer', () => {
  const approveLost = () =>
    jest.fn(async () => {
      throw lost();
    });
  const openApprove = async () => {
    fireEvent.click(await screen.findByRole('button', { name: 'Approve…' }));
    const confirm = within(dialog()).getByRole('button', {
      name: 'Approve the request',
    });
    await waitFor(() =>
      expect(confirm).not.toHaveAttribute('data-pending', 'true'),
    );
    return confirm;
  };

  it('shows the request as read again, with nothing more to read', async () => {
    let called = false;
    await show(
      adminApi({
        getApproval: jest.fn(async () =>
          approval({ externalSinceRequest: called }),
        ),
        approveRequest: jest.fn(async () => {
          called = true;
          throw lost();
        }),
      }),
      requests(),
      DETAIL,
    );
    fireEvent.click(await openApprove());
    expect(await within(dialog()).findByRole('checkbox')).toBeInTheDocument();
    expect(
      within(dialog()).queryByRole('button', { name: 'Read again' }),
    ).toBeNull();
  });

  it('keeps a duration chosen before the request could be read', async () => {
    let reads = 0;
    let fail!: () => void;
    await show(
      adminApi({
        getApproval: jest.fn(async () => {
          reads += 1;
          if (reads === 1) return approval();
          if (reads === 2)
            await new Promise<void>(resolve => {
              fail = resolve;
            });
          throw lost();
        }),
        approveRequest: approveLost(),
      }),
      requests(),
      DETAIL,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Approve…' }));
    fireEvent.click(
      within(dialog()).getByRole('button', { name: /License duration/ }),
    );
    fireEvent.click(screen.getByRole('option', { name: '3 months' }));
    await act(async () => fail());
    await within(dialog()).findByRole('button', { name: 'Read again' });
    const confirm = within(dialog()).getByRole('button', {
      name: 'Approve the request',
    });
    expect(confirm).not.toHaveAttribute('data-pending', 'true');
    expect(confirm).toBeDisabled();
  });

  it('keeps a delayed request that is still pending', async () => {
    await show(
      adminApi({
        abandonDelayed: jest.fn(async () => {
          throw lost();
        }),
      }),
      delayed(),
    );
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'Abandon john.doe@example.com',
      }),
    );
    fireEvent.change(within(dialog()).getByLabelText(/Reason for abandoning/), {
      target: { value: 'Stuck' },
    });
    fireEvent.click(
      within(dialog()).getByRole('button', { name: 'Abandon the request' }),
    );
    await waitFor(() => expect(dialog()).toHaveTextContent('still waiting'));
  });

  it('drops what it said of the lost answer at the next try', async () => {
    await show(
      adminApi({
        removeWaiting: jest
          .fn()
          .mockRejectedValueOnce(lost())
          .mockRejectedValue(
            new GcaApiError('UPSTREAM_UNAVAILABLE', 'Google cannot say', 503),
          ),
      }),
      waiting(),
    );
    await remove();
    await waitFor(() => expect(dialog()).toHaveTextContent('still waiting'));
    confirmRemove();
    await waitFor(() =>
      expect(dialog()).toHaveTextContent('Google cannot say'),
    );
    expect(dialog()).not.toHaveTextContent('We do not know');
  });

  it('left by the back button, tells a CONFLICT without claiming', async () => {
    const slow = held();
    await show(
      adminApi({
        rejectRequest: jest
          .fn()
          .mockRejectedValueOnce(lost())
          .mockImplementation(async () => {
            await slow.wait;
            throw conflict();
          }),
      }),
      <>
        {requests()}
        <BrowserBack />
      </>,
      '/?view=admin&section=requests',
    );
    // Opened from the list, so that the back button leaves it.
    fireEvent.click(await screen.findByRole('button', { name: /^Open/ }));
    await reject();
    await waitFor(() => expect(dialog()).toHaveTextContent('still waiting'));
    fireEvent.click(
      within(dialog()).getByRole('button', { name: 'Reject the request' }),
    );
    fireEvent.click(screen.getByTestId('back'));
    await act(async () => slow.release());
    await waitFor(() =>
      expect(document.body).toHaveTextContent(
        'The server answered (CONFLICT): this request was already removed',
      ),
    );
    expect(document.body).toHaveTextContent(
      'Whether your first try was taken is not known.',
    );
  });
});

describe('the last survivors', () => {
  it('keeps what was read on screen while My license reads again after a failure', async () => {
    const slow = held();
    let reads = 0;
    const getStatus = jest.fn(async () => {
      reads += 1;
      if (reads === 2) throw lost();
      if (reads > 2) await slow.wait;
      return status;
    });
    await show(
      { getStatus, escalate: jest.fn().mockRejectedValue(lost()) },
      <MyLicensePage />,
    );
    const field = await screen.findByRole('textbox', {
      name: /Justification/,
    });
    fireEvent.change(field, { target: { value: 'I need it' } });
    fireEvent.submit(field.closest('form')!);
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
    await screen.findByRole('button', { name: 'Retrying…' });
    expect(
      screen.getByRole('textbox', { name: /Justification/ }),
    ).toBeVisible();
    expect(screen.queryByText('Reading your license status again…')).toBeNull();
  });

  it('says that the administration rights shown were read earlier', async () => {
    await show(
      adminApi(),
      <AdminPage
        capabilities={capabilities()}
        error={{ code: 'X', message: 'no answer' }}
        onRetry={() => {}}
        sections={[]}
        section={null}
      />,
    );
    expect(document.body).toHaveTextContent(EARLIER);
  });
});
