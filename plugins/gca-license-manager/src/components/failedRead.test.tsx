/**
 * Issue #179: an action, then a read that fails, or an answer that is lost: nothing the reader had is taken away, on
 * every page of the plugin.
 */
import { renderInTestApp, TestApiProvider } from '@backstage/test-utils';
import type { MeStatus } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { GcaApiError, gcaLicenseManagerApiRef } from '../api';
import {
  adminApi,
  approval,
  approvalsPage,
  capabilities,
  waitingEntry,
  waitingPage,
} from './adminTestData';
import { CodesView } from './CodesView';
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
    await waitFor(() => expect(alert).toHaveTextContent('still in the list'));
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

  it('closes the dialog once the entry is found gone', async () => {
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
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'We do not know whether it was done (NETWORK).',
    );
    expect(await screen.findByText('Nobody is waiting')).toBeInTheDocument();
  });

  it('keeps the reason while nothing can be read, and reads again on demand', async () => {
    const { read, state } = once(waitingPage([waitingEntry()]));
    const api = failing(read);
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
    await waitFor(() =>
      expect(dialog()).toHaveTextContent('still in the list'),
    );
    expect(reason()).toHaveValue('Left the team');
    expect(api.removeWaiting).toHaveBeenCalledTimes(1);
  });
});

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
});
