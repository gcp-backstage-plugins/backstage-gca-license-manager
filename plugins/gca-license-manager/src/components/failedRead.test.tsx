/**
 * Issue #179: an action, then a read that fails, or an answer that is lost: nothing the reader had is taken away, on
 * every page of the plugin.
 */
import { renderInTestApp, TestApiProvider } from '@backstage/test-utils';
import type { MeStatus } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import {
  act,
  fireEvent,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { GcaApiError, gcaLicenseManagerApiRef } from '../api';
import {
  adminApi,
  approval,
  approvalsPage,
  capabilities,
  delayedEntry,
  delayedPage,
  entryState,
  waitingEntry,
  waitingPage,
} from './adminTestData';
import { CodesView } from './CodesView';
import { DelayedView } from './DelayedView';
import { LeftOutcomes } from './LeftOutcomes';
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

  it('stays a refusal after a lost answer while the entry is still open', async () => {
    await show(adminApi({ removeWaiting: lostOnce() }), waiting());
    await remove();
    await waitFor(() => expect(dialog()).toHaveTextContent('still waiting'));
    confirmRemove();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Nothing was changed (CONFLICT)',
    );
  });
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
      expect(document.body).toHaveTextContent('was not taken (CONFLICT)'),
    );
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
  const held = () => {
    let release!: () => void;
    const wait = new Promise<void>(resolve => {
      release = resolve;
    });
    return { wait, release: () => release() };
  };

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

describe('My license', () => {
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

  it('says after a lost answer that a CONFLICT means it is already recorded', async () => {
    await show(
      {
        getStatus: jest.fn(async () => status),
        escalate: jest
          .fn()
          .mockRejectedValueOnce(lost())
          .mockRejectedValue(
            new GcaApiError('CONFLICT', 'already escalated', 409),
          ),
      },
      <MyLicensePage />,
    );
    const field = await screen.findByRole('textbox', {
      name: /Justification/,
    });
    fireEvent.submit(field.closest('form')!);
    await waitFor(() =>
      expect(document.body).toHaveTextContent('what is recorded now'),
    );
    fireEvent.submit(field.closest('form')!);
    await waitFor(() =>
      expect(document.body).toHaveTextContent('already recorded'),
    );
    expect(document.body).not.toHaveTextContent('The action failed');
  });
});
