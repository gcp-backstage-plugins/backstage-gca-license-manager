import { renderInTestApp, TestApiProvider } from '@backstage/test-utils';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { useNavigate } from 'react-router-dom';
import type { MeStatus } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import { GcaApiError, gcaLicenseManagerApiRef } from '../api';
import {
  adminApi,
  approval,
  approvalsPage,
  capabilities,
  poolStatus,
} from './adminTestData';
import { RequestsView } from './RequestsView';

type Api = ReturnType<typeof adminApi>;

const PENDING = approval();

/** The back button of the browser. */
function BrowserBack() {
  const navigate = useNavigate();
  return (
    <button type="button" data-testid="back" onClick={() => navigate(-1)}>
      back
    </button>
  );
}

async function render(
  api: Api,
  shadowMode = false,
  query = '',
  rejectionEmail = true,
) {
  await renderInTestApp(
    <TestApiProvider apis={[[gcaLicenseManagerApiRef, api]]}>
      <RequestsView
        durations={capabilities().durations}
        shadowMode={shadowMode}
        rejectionEmail={rejectionEmail}
      />
      <BrowserBack />
    </TestApiProvider>,
    { routeEntries: [`/?view=admin&section=requests${query}`] },
  );
}

const button = (name: string | RegExp) => screen.getByRole('button', { name });
const findButton = (name: string | RegExp) =>
  screen.findByRole('button', { name });
const open = (api: Api, shadowMode = false) =>
  render(api, shadowMode, '&request=7');
const dialog = () => screen.getByRole('alertdialog');

async function openApprove() {
  fireEvent.click(await findButton('Approve…'));
  const confirm = await within(dialog()).findByRole('button', {
    name: 'Approve the request',
  });
  // It waits for the request to be read again.
  await waitFor(() =>
    expect(confirm).not.toHaveAttribute('data-pending', 'true'),
  );
  return confirm;
}

async function openReject(reason?: string) {
  fireEvent.click(await findButton('Reject…'));
  const field = within(dialog()).getByLabelText(/Reason for the rejection/);
  const confirm = within(dialog()).getByRole('button', {
    name: 'Reject the request',
  });
  await waitFor(() =>
    expect(confirm).not.toHaveAttribute('data-pending', 'true'),
  );
  if (reason !== undefined)
    fireEvent.change(field, { target: { value: reason } });
  return field;
}
const confirmReject = () =>
  fireEvent.click(
    within(dialog()).getByRole('button', { name: 'Reject the request' }),
  );

const conflict = (message: string, details?: Record<string, unknown>) =>
  new GcaApiError('CONFLICT', message, 409, details);

// Issue #93, spec §5.1.
describe('the escalated requests view: the list', () => {
  it('shows who asks, why, what the directory said and when it expires', async () => {
    await render(
      adminApi({
        listApprovals: jest.fn(async () =>
          approvalsPage([
            PENDING,
            approval({
              id: 8,
              userEmail: 'jane.doe@example.com',
              own: true,
              previousRequests: 2,
              previousRejections: 1,
              directory: { ...PENDING.directory, accountType: 'external' },
            }),
          ]),
        ),
      }),
    );
    const [first, second] = (await screen.findAllByRole('listitem')).map(li =>
      within(li),
    );
    expect(
      first.getByRole('heading', { name: 'john.doe@example.com' }),
    ).toBeInTheDocument();
    for (const text of ['I need it for a migration', '1 month', '2030-03-17'])
      expect(screen.getAllByRole('listitem')[0]).toHaveTextContent(text);
    expect(first.queryByText('External account')).toBeNull();
    expect(second.getByText('External account')).toBeInTheDocument();
    expect(second.getByText('Your own request')).toBeInTheDocument();
  });

  it('says it is loading', async () => {
    await render(
      adminApi({ listApprovals: jest.fn(() => new Promise<never>(() => {})) }),
    );
    expect(screen.getByText('Loading the requests…')).toHaveAttribute(
      'aria-busy',
      'true',
    );
  });

  it('says that nothing is waiting', async () => {
    await render(
      adminApi({ listApprovals: jest.fn(async () => approvalsPage([])) }),
    );
    expect(
      await screen.findByText('No request is waiting'),
    ).toBeInTheDocument();
  });

  it('shows the error code and retries', async () => {
    let fail = true;
    await render(
      adminApi({
        listApprovals: jest.fn(async () => {
          if (fail) throw new GcaApiError('INTERNAL_ERROR', 'boom', 500);
          return approvalsPage([PENDING]);
        }),
      }),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'INTERNAL_ERROR',
    );
    fail = false;
    fireEvent.click(button('Retry'));
    expect(await screen.findByRole('listitem')).toBeInTheDocument();
  });

  it('pages, and filters without any address', async () => {
    const api = adminApi({
      listApprovals: jest.fn(async q =>
        approvalsPage([PENDING], { total: 45, offset: q.offset }),
      ),
    });
    await render(api);
    expect(
      await screen.findByText('Requests 1 to 1 of 45'),
    ).toBeInTheDocument();
    expect(api.listApprovals).toHaveBeenLastCalledWith({
      limit: 20,
      offset: 0,
    });
    fireEvent.click(button('Next page'));
    expect(
      await screen.findByText('Requests 21 to 21 of 45'),
    ).toBeInTheDocument();
    fireEvent.click(button('More filters'));
    fireEvent.change(screen.getByLabelText('Site'), {
      target: { value: 'Site 1' },
    });
    fireEvent.change(screen.getByLabelText('Escalated from'), {
      target: { value: '2030-03-01' },
    });
    fireEvent.click(button('Apply filters'));
    await waitFor(() =>
      expect(api.listApprovals).toHaveBeenLastCalledWith({
        limit: 20,
        offset: 0,
        site: 'Site 1',
        from: '2030-03-01',
      }),
    );
    expect(screen.getByLabelText('Requester e-mail')).toHaveValue('');
    fireEvent.click(button('Clear filters'));
    await waitFor(() =>
      expect(api.listApprovals).toHaveBeenLastCalledWith({
        limit: 20,
        offset: 0,
      }),
    );
  });

  it('refuses a date that is not one, without a call', async () => {
    const api = adminApi();
    await render(api);
    await screen.findByRole('listitem');
    fireEvent.click(button('More filters'));
    fireEvent.change(screen.getByLabelText('Escalated from'), {
      target: { value: '2030-13-01' },
    });
    fireEvent.click(button('Apply filters'));
    expect(
      await screen.findByText('Enter a date as YYYY-MM-DD.'),
    ).toBeInTheDocument();
    expect(api.listApprovals).toHaveBeenCalledTimes(1);
  });

  // Seen in the browser: after a decision the card left is gone, and the focus fell on the page.
  it.each([
    [[approval({ id: 8, userEmail: 'jane.doe@example.com' })], 'Requests 1'],
    [[], 'No request is waiting'],
  ])(
    'keeps the focus on the list without the card left',
    async (rest, words) => {
      let reads = 0;
      await render(
        adminApi({
          listApprovals: jest.fn(async () =>
            approvalsPage(++reads === 1 ? [PENDING] : rest),
          ),
        }),
      );
      fireEvent.click(
        await findButton('Open the request of john.doe@example.com'),
      );
      fireEvent.click(await findButton('Back to the requests'));
      await waitFor(() => expect(reads).toBe(2));
      await waitFor(() => {
        expect(document.activeElement).not.toBe(document.body);
        expect(document.activeElement).toHaveTextContent(words);
      });
    },
  );

  it('opens a request from its card, and comes back', async () => {
    const api = adminApi();
    await render(api);
    fireEvent.click(
      await findButton('Open the request of john.doe@example.com'),
    );
    const heading = await screen.findByRole('heading', {
      name: 'john.doe@example.com',
      level: 2,
    });
    await waitFor(() => expect(heading).toHaveFocus());
    expect(api.getApproval).toHaveBeenCalledWith(7);
    fireEvent.click(button('Back to the requests'));
    await waitFor(() =>
      expect(button('Open the request of john.doe@example.com')).toHaveFocus(),
    );
  });
});

describe('the escalated requests view: one request', () => {
  it('shows the answers by their labels, the directory and the history', async () => {
    await open(
      adminApi({
        getApproval: jest.fn(async () =>
          approval({
            history: [
              {
                id: 3,
                status: 'REJECTED',
                createdAt: '2030-01-01T00:00:00.000Z',
                duration: '3M',
                decision: {
                  decision: 'REJECTED',
                  at: '2030-01-02T00:00:00.000Z',
                  by: 'alice.admin@example.com',
                  reason: 'Not this quarter',
                },
                failureReason: null,
              },
            ],
          }),
        ),
      }),
    );
    expect(await screen.findByText('Main use case')).toBeInTheDocument();
    expect(screen.queryByText('use_case')).toBeNull();
    for (const text of [
      'Data / ML',
      'Project B',
      'Refused by the eligibility rules',
      'CODE_MISSING',
      'BU 1',
      'Not provided',
      'Not this quarter',
    ])
      expect(document.body).toHaveTextContent(text);
    expect(document.body).toHaveTextContent(
      'Became external since the requestNo',
    );
    expect(document.body).not.toHaveTextContent('your own request');
  });

  it('says that the request is their own', async () => {
    await open(
      adminApi({ getApproval: jest.fn(async () => approval({ own: true })) }),
    );
    expect(
      await screen.findByText(/This is your own request/),
    ).toBeInTheDocument();
    expect(button('Approve…')).toBeInTheDocument();
  });

  it('says whether a seat is free, or the position in the waiting list', async () => {
    await open(
      adminApi({
        getStatus: jest.fn(async () =>
          poolStatus({
            assigned: 10,
            total: 10,
            effectiveAvailable: 0,
            exhausted: true,
            nextPosition: 4,
          }),
        ),
      }),
    );
    expect(
      await screen.findByText(
        /No seat can be given now: approved, this request would be number 4 in the waiting list/,
      ),
    ).toBeInTheDocument();
  });

  it('says that the seats are not known when the counters cannot be read', async () => {
    await open(adminApi());
    expect(
      await screen.findByText('Seat availability is not known here.'),
    ).toBeInTheDocument();
  });

  it('shows a decided request without any action', async () => {
    await open(
      adminApi({
        getApproval: jest.fn(async () =>
          approval({
            status: 'PENDING_ADMIN',
            expiresAt: null,
            decision: {
              decision: 'APPROVED',
              at: '2030-03-03T00:00:00.000Z',
              by: 'alice.admin@example.com',
              reason: null,
            },
          }),
        ),
      }),
    );
    expect(
      await screen.findByText(
        /Approved by alice.admin@example.com on 2030-03-03, being processed/,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve…' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reject…' })).toBeNull();
  });

  it('offers only to reject in shadow mode, and says why', async () => {
    await open(adminApi(), true);
    expect(await findButton('Reject…')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve…' })).toBeNull();
    expect(
      screen.getByText(/Shadow mode is on: no request can be approved/),
    ).toBeInTheDocument();
    // Nothing about seats where nothing can be approved.
    expect(document.body).not.toHaveTextContent('Seat availability');
  });

  it('shows the error code of a read and retries', async () => {
    let fail = true;
    await open(
      adminApi({
        getApproval: jest.fn(async () => {
          if (fail) throw new GcaApiError('NOT_FOUND', 'no such request', 404);
          return PENDING;
        }),
      }),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent('NOT_FOUND');
    fail = false;
    fireEvent.click(button('Retry'));
    expect(await findButton('Approve…')).toBeInTheDocument();
  });
});

describe('the escalated requests view: approving', () => {
  it('approves with the duration asked, once however often it is pressed', async () => {
    let answer!: () => void;
    const api = adminApi();
    const done = api.approveRequest;
    api.approveRequest = jest.fn(
      (id, body) =>
        new Promise(resolve => {
          answer = () => resolve(done(id, body));
        }),
    );
    await open(api);
    const confirm = await openApprove();
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    // Pending, not disabled: the focus stays on the button.
    expect(confirm).not.toBeDisabled();
    answer();
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(api.approveRequest).toHaveBeenCalledTimes(1);
    expect(api.approveRequest).toHaveBeenCalledWith(7, { duration: '1M' });
    const notice = await screen.findByRole('status', {
      name: 'Outcome of the decision',
    });
    expect(notice).toHaveTextContent('License given');
    await waitFor(() => expect(notice).toHaveFocus());
    // The request is read again: what is shown is what is stored.
    expect(api.getApproval).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['QUEUED', 'Approved: waiting for a seat', 'number 3'],
    ['BUFFERED', 'Approved: being processed', 'retried'],
    ['PROCESSING', 'Approved: being processed', 'processed later'],
    ['FAILED', 'Approved, but no license', 'the request is closed'],
  ] as const)('tells the truth on %s', async (outcome, title, detail) => {
    const messages = {
      QUEUED: 'Approved: in the waiting list.',
      BUFFERED: 'Approved: retried later.',
      PROCESSING: 'Approved, processed later.',
      FAILED: 'Approved, but it failed: the request is closed.',
    };
    await open(
      adminApi({
        approveRequest: jest.fn(async () => ({
          ...approval(),
          outcome,
          message: messages[outcome],
          ...(outcome === 'QUEUED' ? { queuePosition: 3 } : {}),
        })),
      }),
    );
    fireEvent.click(await openApprove());
    const notice = await screen.findByLabelText('Outcome of the decision');
    expect(notice).toHaveTextContent(title);
    expect(notice).toHaveTextContent(detail);
    expect(notice).not.toHaveTextContent('License given');
  });

  it('says Google refused, not that the pool is full', async () => {
    await open(
      adminApi({
        approveRequest: jest.fn(async () => ({
          ...approval(),
          outcome: 'QUEUED' as const,
          refusedByGoogle: true,
          queuePosition: 1,
          message: 'Approved, but Google refused the access.',
        })),
      }),
    );
    fireEvent.click(await openApprove());
    const notice = await screen.findByLabelText('Outcome of the decision');
    expect(notice).toHaveTextContent('Google refused the license manager');
    expect(notice).not.toHaveTextContent('waiting for a seat');
  });

  it('asks the explicit confirmation of an account that became external, and only then', async () => {
    const api = adminApi({
      getApproval: jest.fn(async () =>
        approval({ externalSinceRequest: true }),
      ),
    });
    await open(api);
    // Before any click.
    expect(
      await screen.findByText(/This account became external since/),
    ).toBeInTheDocument();
    const confirm = await openApprove();
    const box = within(dialog()).getByRole('checkbox', {
      name: /external/,
    });
    fireEvent.click(confirm);
    expect(api.approveRequest).not.toHaveBeenCalled();
    expect(within(dialog()).getByRole('alert')).toHaveTextContent(
      'Confirm that an external account may get a license.',
    );
    expect(box).toHaveFocus();
    fireEvent.click(box);
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(api.approveRequest).toHaveBeenCalledWith(7, {
        duration: '1M',
        acknowledgeExternal: true,
      }),
    );
  });

  it('does not ask it of the others, and says when nobody can tell', async () => {
    await open(
      adminApi({
        getApproval: jest.fn(async () =>
          approval({ externalSinceRequest: null }),
        ),
      }),
    );
    expect(
      await screen.findByText('Cannot be told right now'),
    ).toBeInTheDocument();
    await openApprove();
    expect(within(dialog()).queryByRole('checkbox')).toBeNull();
  });

  it('asks it when the server finds the account external at the last moment', async () => {
    const api = adminApi();
    const done = api.approveRequest;
    api.approveRequest = jest.fn(async (id, body) => {
      if (!body.acknowledgeExternal)
        throw conflict('this account became external', {
          reason: 'external-since-request',
        });
      return done(id, body);
    });
    await open(api);
    fireEvent.click(await openApprove());
    const box = await within(dialog()).findByRole('checkbox');
    fireEvent.click(box);
    fireEvent.click(button('Approve the request'));
    expect(
      await screen.findByLabelText('Outcome of the decision'),
    ).toHaveTextContent('License given');
  });

  it('reads the request again before the dialog can confirm, and stops on a change', async () => {
    let reads = 0;
    const api = adminApi({
      getApproval: jest.fn(async () =>
        ++reads === 1 ? PENDING : approval({ status: 'ABANDONED' }),
      ),
    });
    await open(api);
    fireEvent.click(await findButton('Approve…'));
    const notice = await screen.findByRole('alert');
    expect(notice).toHaveTextContent('changed while you were reading it');
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(api.approveRequest).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Approve…' })).toBeNull();
  });

  it('says who decided already, and reads the request again', async () => {
    let decided = false;
    const api = adminApi({
      getApproval: jest.fn(async () =>
        decided ? approval({ status: 'REJECTED' }) : PENDING,
      ),
      approveRequest: jest.fn(async () => {
        decided = true;
        throw conflict(
          'this request was already rejected by alice.admin@example.com',
        );
      }),
    });
    await open(api);
    fireEvent.click(await openApprove());
    const notice = await screen.findByRole('alert');
    expect(notice).toHaveTextContent(
      'already rejected by alice.admin@example.com',
    );
    expect(notice).toHaveTextContent('CONFLICT');
    expect(notice).not.toHaveTextContent('still waiting');
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Approve…' })).toBeNull(),
    );
  });

  it('tells what to do about a person who left', async () => {
    await open(
      adminApi({
        approveRequest: jest.fn(async () => {
          throw conflict('the directory does not know this account');
        }),
      }),
    );
    fireEvent.click(await openApprove());
    const notice = await screen.findByRole('alert');
    expect(notice).toHaveTextContent(
      'the directory does not know this account',
    );
    expect(notice).toHaveTextContent(
      'The request is still waiting: you can reject it, or leave it to expire.',
    );
    await waitFor(() => expect(notice).toHaveFocus());
  });

  it.each([
    [
      new GcaApiError('UPSTREAM_UNAVAILABLE', 'no directory', 503),
      'The directory is unavailable: nothing was decided. Try again later.',
    ],
    [
      new GcaApiError('FORBIDDEN', 'required', 403),
      'You do not have permission to decide on requests.',
    ],
    [
      new GcaApiError('INVALID_REQUEST', 'this duration is not offered', 400, {
        field: 'duration',
      }),
      'this duration is not offered',
    ],
  ])('keeps the dialog open on %s', async (error, words) => {
    await open(
      adminApi({
        approveRequest: jest.fn(async () => {
          throw error;
        }),
      }),
    );
    fireEvent.click(await openApprove());
    const alert = await within(dialog()).findByRole('alert');
    expect(alert).toHaveTextContent(words);
    expect(alert).toHaveTextContent(error.code);
  });

  it('claims nothing when the answer is lost', async () => {
    await open(
      adminApi({
        approveRequest: jest.fn(async () => {
          throw new GcaApiError('NETWORK', 'Failed to fetch');
        }),
      }),
    );
    fireEvent.click(await openApprove());
    const notice = await within(dialog()).findByRole('alert');
    expect(notice).toHaveTextContent(
      'We do not know whether your decision was taken (NETWORK)',
    );
    expect(dialog()).not.toHaveTextContent('nothing was decided');
  });

  it('gives another of the durations offered', async () => {
    const api = adminApi();
    await open(api);
    const confirm = await openApprove();
    fireEvent.click(
      within(dialog()).getByRole('button', { name: /License duration/ }),
    );
    fireEvent.click(screen.getByRole('option', { name: '3 months' }));
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(api.approveRequest).toHaveBeenCalledWith(7, { duration: '3M' }),
    );
  });

  it('asks for a duration when the one requested is not offered anymore', async () => {
    const api = adminApi({
      getApproval: jest.fn(async () => approval({ duration: '2Y' })),
    });
    await open(api);
    fireEvent.click(await openApprove());
    expect(api.approveRequest).not.toHaveBeenCalled();
    expect(dialog()).toHaveTextContent('Choose an answer.');
  });

  it('gives the focus back to the button after a cancellation', async () => {
    await open(adminApi());
    await openApprove();
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(button('Approve…')).toHaveFocus());
  });
});

describe('the escalated requests view: rejecting', () => {
  it('needs a reason, which the person will read', async () => {
    const api = adminApi();
    await open(api);
    const field = await openReject('   ');
    expect(dialog()).toHaveTextContent('will read this reason');
    confirmReject();
    expect(within(dialog()).getByRole('alert')).toHaveTextContent(
      'Write the reason of the rejection.',
    );
    expect(field).toHaveFocus();
    expect(api.rejectRequest).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: 'Not this year' } });
    confirmReject();
    await waitFor(() =>
      expect(api.rejectRequest).toHaveBeenCalledWith(7, {
        reason: 'Not this year',
      }),
    );
    expect(
      await screen.findByLabelText('Outcome of the decision'),
    ).toHaveTextContent('Request rejected');
  });

  it('says that no e-mail goes out in shadow mode', async () => {
    await open(adminApi(), true);
    await openReject();
    expect(dialog()).toHaveTextContent('no e-mail is sent');
  });

  it('refreshes and says who decided on 409', async () => {
    const api = adminApi({
      rejectRequest: jest.fn(async () => {
        throw conflict(
          'this request was already approved by alice.admin@example.com',
        );
      }),
    });
    await open(api);
    await openReject('no');
    confirmReject();
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'already approved by alice.admin@example.com',
    );
    // Read, read again for the dialog, then after the refusal.
    expect(api.getApproval).toHaveBeenCalledTimes(3);
  });

  it('keeps the text of a reason that could not be sent', async () => {
    await open(
      adminApi({
        rejectRequest: jest.fn(async () => {
          throw new GcaApiError('FORBIDDEN', 'required', 403);
        }),
      }),
    );
    const field = await openReject('no');
    confirmReject();
    expect(await within(dialog()).findByRole('alert')).toHaveTextContent(
      'FORBIDDEN',
    );
    expect(field).toHaveValue('no');
  });
});

const DECIDED = approval({
  status: 'ASSIGNED',
  decision: {
    decision: 'APPROVED',
    at: '2030-03-03T00:00:00.000Z',
    by: 'alice.admin@example.com',
    reason: null,
  },
});

/** Answers that are not the backend's refusal with a code: what was done with the call is not known. */
const UNKNOWN_ANSWERS = [
  new GcaApiError('HTTP_503', 'Service Unavailable', 503),
  new GcaApiError('HTTP_504', 'Gateway Timeout', 504),
  new GcaApiError('HTTP_403', 'Forbidden', 403),
  new GcaApiError('INTERNAL', 'Internal error', 500),
  new GcaApiError('UPSTREAM_ERROR', 'bad gateway', 502),
  new GcaApiError('NETWORK', 'Failed to fetch'),
  new GcaApiError('INVALID_ANSWER', 'Unexpected token <', 200),
];

/** The request waits, then `after` once a decision was called. */
function decides(
  failure: Error | undefined,
  after: () => Promise<ReturnType<typeof approval>> = async () => DECIDED,
) {
  let called = false;
  const decide = async () => {
    called = true;
    if (failure) throw failure;
    return DECIDED;
  };
  return adminApi({
    getApproval: jest.fn(async () => (called ? after() : PENDING)),
    approveRequest: jest.fn(async () => ({
      ...(await decide()),
      outcome: 'ASSIGNED' as const,
      message: 'Approved: the license is active.',
    })),
    rejectRequest: jest.fn(decide),
  });
}

const never = () => new Promise<never>(() => {});

/** Nothing of the request as it was before the decision. */
function expectNoOldState() {
  expect(document.body).not.toHaveTextContent('Waiting for a decision');
  expect(document.body).not.toHaveTextContent('still waiting');
  expect(document.body).not.toHaveTextContent('Check below');
  expect(screen.queryByRole('button', { name: 'Approve…' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Reject…' })).toBeNull();
}

describe('the escalated requests view: an answer that says nothing', () => {
  it.each(UNKNOWN_ANSWERS)(
    'says it does not know after %s, and shows what is recorded',
    async failure => {
      await open(decides(failure));
      fireEvent.click(await openApprove());
      const notice = await screen.findByRole('alert');
      expect(notice).toHaveTextContent(
        `We do not know whether your decision was taken (${
          (failure as GcaApiError).code
        }).`,
      );
      await waitFor(() =>
        expect(notice).toHaveTextContent('what is recorded now'),
      );
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(document.body).not.toHaveTextContent('nothing was decided');
      expect(document.body).not.toHaveTextContent('was not taken');
      expect(document.body).toHaveTextContent(
        'Approved by alice.admin@example.com',
      );
    },
  );

  it('says the same of a rejection, and that a waiting request still waits', async () => {
    await open(
      decides(
        new GcaApiError('HTTP_503', 'Service Unavailable', 503),
        async () => PENDING,
      ),
    );
    const field = await openReject('no');
    confirmReject();
    const asked = await within(dialog()).findByRole('alert');
    await waitFor(() =>
      expect(asked).toHaveTextContent('it is still waiting for a decision'),
    );
    expect(field).toHaveValue('no');
    // Left there, the page says it.
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
    const notice = await screen.findByRole('alert');
    expect(notice).toHaveTextContent(
      'We do not know whether your decision was taken (HTTP_503).',
    );
    await waitFor(() =>
      expect(notice).toHaveTextContent('it is still waiting for a decision'),
    );
    expect(button('Reject…')).toBeInTheDocument();
  });

  it.each([
    ['a refusal', conflict('this request was already approved by someone')],
    ['a success', undefined],
  ])(
    'shows nothing of the old request while it is read again after %s',
    async (_, failure) => {
      await open(decides(failure, never));
      fireEvent.click(await openApprove());
      expect(
        await screen.findByText('Reading the request again…'),
      ).toHaveAttribute('aria-busy', 'true');
      expectNoOldState();
    },
  );

  it('says in the dialog that a lost answer is being read again', async () => {
    await open(decides(new GcaApiError('NETWORK', 'cut'), never));
    fireEvent.click(await openApprove());
    const asked = await within(dialog()).findByRole('alert');
    expect(asked).toHaveTextContent('It is being read again.');
    expect(document.body).not.toHaveTextContent('nothing was decided');
  });

  it('says that the request could not be read again, and offers no decision', async () => {
    await open(
      decides(new GcaApiError('NETWORK', 'cut'), async () => {
        throw new GcaApiError('NETWORK', 'Failed to fetch');
      }),
    );
    fireEvent.click(await openApprove());
    await within(dialog()).findByRole('button', { name: 'Read again' });
    expect(dialog()).toHaveTextContent('It could not be read again');
    expect(
      within(dialog()).getByRole('button', { name: 'Approve the request' }),
    ).toBeDisabled();
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
    await screen.findByRole('button', { name: 'Retry' });
    expect(document.body).toHaveTextContent('It could not be read again');
    expect(document.body).toHaveTextContent('read earlier');
    expect(button('Approve…')).toBeDisabled();
    expect(button('Reject…')).toBeDisabled();
  });

  it('offers no decision when the request cannot be read again before it', async () => {
    let reads = 0;
    const api = adminApi({
      getApproval: jest.fn(async () => {
        if (++reads === 2) throw new GcaApiError('NETWORK', 'Failed to fetch');
        return PENDING;
      }),
    });
    await open(api);
    fireEvent.click(await findButton('Approve…'));
    const notice = await screen.findByRole('alert');
    expect(notice).toHaveTextContent(
      'The request could not be read again (NETWORK): nothing was sent.',
    );
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await waitFor(() => expect(reads).toBe(3));
    expect(api.approveRequest).not.toHaveBeenCalled();
  });

  it.each([
    ['an approval', undefined, 'License given.'],
    [
      'a lost answer',
      new GcaApiError('NETWORK', 'cut'),
      'We do not know whether your decision was taken (NETWORK).',
    ],
    [
      'a refusal',
      conflict('already decided'),
      'Your decision was not taken (CONFLICT): already decided',
    ],
    [
      'no directory',
      new GcaApiError('UPSTREAM_UNAVAILABLE', 'no directory', 503),
      'Your decision was not taken (UPSTREAM_UNAVAILABLE): no directory',
    ],
  ])(
    'tells the outcome of %s after the back button of the browser',
    async (_, failure, words) => {
      let finish!: () => void;
      const held = new Promise<void>(resolve => {
        finish = resolve;
      });
      const api = decides(failure);
      const approve = api.approveRequest;
      api.approveRequest = jest.fn(async (id, body) => {
        await held;
        return approve(id, body);
      });
      await render(api);
      fireEvent.click(
        await findButton('Open the request of john.doe@example.com'),
      );
      fireEvent.click(await openApprove());
      fireEvent.click(screen.getByTestId('back'));
      await findButton('Open the request of john.doe@example.com');
      const reads = api.listApprovals.mock.calls.length;
      finish();
      const notice = await screen.findByText(
        // test: words come from the test, brackets and dots escaped
        // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
        new RegExp(words.replace(/[().]/g, '\\$&')),
      );
      expect(notice).toHaveTextContent('john.doe@example.com');
      await waitFor(() =>
        expect(api.listApprovals.mock.calls.length).toBeGreaterThan(reads),
      );
    },
  );

  it('reads a request reopened before the answer arrived', async () => {
    let finish!: () => void;
    const held = new Promise<void>(resolve => {
      finish = resolve;
    });
    const api = decides(undefined);
    const approve = api.approveRequest;
    api.approveRequest = jest.fn(async (id, body) => {
      await held;
      return approve(id, body);
    });
    await render(api);
    fireEvent.click(
      await findButton('Open the request of john.doe@example.com'),
    );
    fireEvent.click(await openApprove());
    fireEvent.click(screen.getByTestId('back'));
    fireEvent.click(
      await findButton('Open the request of john.doe@example.com'),
    );
    await findButton('Approve…');
    finish();
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Approve…' })).toBeNull(),
    );
  });

  it('goes back a page when the last page has no request left', async () => {
    const api = adminApi({
      listApprovals: jest.fn(async q =>
        approvalsPage(q.offset === 0 ? [PENDING] : [], {
          total: q.offset === 0 ? 21 : 20,
          offset: q.offset,
        }),
      ),
    });
    await render(api);
    fireEvent.click(await findButton('Next page'));
    await waitFor(() => expect(api.listApprovals).toHaveBeenCalledTimes(3));
    expect(api.listApprovals).toHaveBeenLastCalledWith({
      limit: 20,
      offset: 0,
    });
  });

  it('gives the position in the waiting list when seats are free for others', async () => {
    await open(
      adminApi({
        getStatus: jest.fn(async () =>
          poolStatus({
            assigned: 7,
            total: 10,
            effectiveAvailable: 3,
            exhausted: false,
            nextPosition: 4,
          }),
        ),
      }),
    );
    expect(
      await screen.findByText(
        /No seat can be given now: approved, this request would be number 4/,
      ),
    ).toBeInTheDocument();
  });

  it('promises no e-mail where the rejection notice is switched off', async () => {
    await render(decides(undefined), false, '&request=7', false);
    await openReject('no');
    expect(dialog()).not.toHaveTextContent('and in an e-mail');
    expect(dialog()).toHaveTextContent('no e-mail is sent for a rejection');
    confirmReject();
    const notice = await screen.findByLabelText('Outcome of the decision');
    expect(notice).not.toHaveTextContent('and in an e-mail');
    expect(notice).toHaveTextContent('no e-mail is sent for a rejection');
  });

  it.each([
    ['approval', openApprove],
    ['rejection', () => openReject()],
  ])(
    'writes the errors of the %s dialog in the darker red',
    async (_, show) => {
      await open(adminApi());
      await show();
      expect(dialog().style.getPropertyValue('--bui-fg-danger')).toBe(
        'var(--bui-fg-danger-on-bg)',
      );
    },
  );
});

// Issue #95: an escalated renewal asks to extend the license its holder has.
const UNTIL = '2030-04-01T00:00:00.000Z';
const renewal = (licenseEndsAt: string | null = UNTIL) =>
  approval({ renewal: { licenseEndsAt } });
const renewalApi = (
  request = renewal(),
  more: Parameters<typeof adminApi>[0] = {},
) =>
  adminApi({
    getApproval: jest.fn(async () => request),
    getStatus: jest.fn(async () =>
      poolStatus({
        assigned: 10,
        total: 10,
        effectiveAvailable: 0,
        exhausted: true,
        nextPosition: 4,
      }),
    ),
    ...more,
  });

/** Nothing of seats or of the waiting list, which an extension does not touch. */
const expectNoSeat = () => {
  expect(document.body).not.toHaveTextContent('seat');
  expect(document.body).not.toHaveTextContent('waiting list');
};

describe('the escalated requests view: a renewal', () => {
  // When the license runs out is in the detail of the request (issue #138).
  it('says on the card that it is one', async () => {
    await render(
      adminApi({
        listApprovals: jest.fn(async () =>
          approvalsPage([renewal(), approval({ id: 8 }), renewal(null)]),
        ),
      }),
    );
    const [running, plain, ended] = await screen.findAllByRole('listitem');
    expect(within(running).getByText('Renewal')).toBeInTheDocument();
    expect(within(plain).queryByText('Renewal')).toBeNull();
    expect(plain).not.toHaveTextContent('License');
    expect(within(ended).getByText('Renewal')).toBeInTheDocument();
  });

  it('speaks of no seat and no waiting list, on the page and in the dialog', async () => {
    await open(renewalApi());
    expect(
      await screen.findByText(
        'This is a renewal: the license runs out on 2030-04-01.',
      ),
    ).toBeInTheDocument();
    await waitFor(() => expectNoSeat());
    await openApprove();
    expect(dialog()).toHaveTextContent('Approve the renewal of');
    expect(dialog()).toHaveTextContent(
      'extends the license, which runs out on 2030-04-01, by the duration chosen',
    );
    expectNoSeat();
  });

  it('says that the license ended meanwhile: this one cannot be approved', async () => {
    await open(renewalApi(renewal(null)));
    expect(
      await screen.findByText(
        /the license it asked to extend has ended meanwhile: approving this one is refused/,
      ),
    ).toBeInTheDocument();
    await openApprove();
    expect(dialog()).toHaveTextContent('has ended meanwhile');
    expect(dialog()).toHaveTextContent('approving this one is refused');
    expect(dialog()).not.toHaveTextContent('The person gets a license');
  });

  it('says that the request replaced a renewal whose license ended', async () => {
    await open(
      renewalApi({
        ...renewal(null),
        renewal: null,
        licenseEndedAt: '2030-03-01T08:00:00.000Z',
      }),
    );
    expect(
      await screen.findByText(
        /license ended on 2030-03-01 while the renewal waited/,
      ),
    ).toBeInTheDocument();
    await openApprove();
    expect(dialog()).toHaveTextContent('waiting list as of that day');
  });

  it('says that an expired license not yet removed cannot be extended', async () => {
    await open(renewalApi(renewal('2020-01-01T00:00:00.000Z')));
    expect(
      await screen.findByText(/ran out on 2020-01-01: approving is refused/),
    ).toBeInTheDocument();
    await openApprove();
    expect(dialog()).not.toHaveTextContent('extends the license');
  });

  it('tells until when the license now runs', async () => {
    let done = false;
    const extended = {
      ...renewal('2030-05-01T00:00:00.000Z'),
      status: 'ASSIGNED' as const,
    };
    await open(
      renewalApi(renewal(), {
        getApproval: jest.fn(async () => (done ? extended : renewal())),
        approveRequest: jest.fn(async () => {
          done = true;
          return {
            ...extended,
            outcome: 'ASSIGNED' as const,
            message: 'Approved: the license now ends on 2030-05-01.',
          };
        }),
      }),
    );
    fireEvent.click(await openApprove());
    const notice = await screen.findByLabelText('Outcome of the decision');
    expect(notice).toHaveTextContent(
      'Renewal approved: the license now ends on 2030-05-01.',
    );
    expect(notice).not.toHaveTextContent('License given');
    await screen.findByText(
      'This was a renewal: the license now ends on 2030-05-01.',
    );
    expect(document.body).toHaveTextContent('StatusLicense renewed');
  });

  it('says that the license given replaces one that had ended', async () => {
    await open(
      renewalApi(renewal(null), {
        approveRequest: jest.fn(async () => ({
          ...renewal(null),
          status: 'ASSIGNED' as const,
          outcome: 'ASSIGNED' as const,
          message: 'Approved: the license is active.',
        })),
      }),
    );
    fireEvent.click(await openApprove());
    const notice = await screen.findByLabelText('Outcome of the decision');
    expect(notice).toHaveTextContent('License given.');
    expect(notice).toHaveTextContent(
      'The license it was to renew had ended: this is a new one.',
    );
  });

  // The words of the server (issue #95), and no advice that they contradict.
  it.each([
    'the license of this renewal has expired: once it is removed, approving assigns a new one',
    'the license of this renewal just ended: try again',
    'this license was renewed since this renewal was asked for: reject the request, approving it would extend the license twice',
  ])('tells the refusal: %s', async message => {
    await open(
      renewalApi(renewal(), {
        approveRequest: jest.fn(async () => {
          throw conflict(message);
        }),
      }),
    );
    fireEvent.click(await openApprove());
    const notice = await screen.findByRole('alert');
    expect(notice).toHaveTextContent(
      `Your decision was not taken (CONFLICT): ${message}`,
    );
    await waitFor(() =>
      expect(notice).toHaveTextContent('The request is still waiting.'),
    );
    expect(notice).not.toHaveTextContent('leave it to expire');
  });

  it('keeps the dialog when the server is busy, to approve again', async () => {
    await open(
      renewalApi(renewal(), {
        approveRequest: jest.fn(async () => {
          throw new GcaApiError('LOCKED', 'Many requests', 423);
        }),
      }),
    );
    fireEvent.click(await openApprove());
    expect(await within(dialog()).findByRole('alert')).toHaveTextContent(
      'Many requests are being processed: nothing was decided. Approve again in a minute. (LOCKED)',
    );
  });

  it('says in the rejection dialog that the license stays as it is', async () => {
    await open(renewalApi());
    await openReject();
    expect(dialog()).toHaveTextContent('Reject the renewal of');
    expect(dialog()).toHaveTextContent(
      'Their license is unchanged: it runs out on 2030-04-01.',
    );
  });
});

it('keeps addresses out of the browser storage', async () => {
  const set = jest.spyOn(Storage.prototype, 'setItem');
  const status: MeStatus | undefined = undefined;
  await render(adminApi({ getStatus: jest.fn(async () => status!) }));
  fireEvent.click(await findButton(/Open the request of/));
  await findButton('Approve…');
  expect(JSON.stringify(set.mock.calls)).not.toContain('@');
  expect(window.location.href).not.toContain('@');
  set.mockRestore();
});

describe('the CSV file of the escalated requests (#97)', () => {
  it('is offered with the filters applied, never a search', async () => {
    const api = adminApi();
    await render(api);
    expect(await findButton('Export CSV')).toBeInTheDocument();
    expect(api.approvalsExportUrl).toHaveBeenLastCalledWith({});
    fireEvent.click(button('More filters'));
    fireEvent.change(screen.getByLabelText('Site'), {
      target: { value: 'Lyon' },
    });
    fireEvent.click(button('Apply filters'));
    await waitFor(() =>
      expect(api.approvalsExportUrl).toHaveBeenLastCalledWith({ site: 'Lyon' }),
    );
    expect(await findButton('Export CSV')).toBeInTheDocument();
  });
});

// Issue #138.
describe('the escalated requests view: the search by e-mail', () => {
  const searchFor = (value: string) => {
    fireEvent.change(screen.getByLabelText('Requester e-mail'), {
      target: { value },
    });
    fireEvent.click(button('Apply filters'));
  };

  it('asks for the address typed, keeps it out of the address bar and of the export', async () => {
    const api = adminApi();
    await render(api);
    await findButton('Export CSV');
    searchFor('  john.doe@example.com ');
    await waitFor(() =>
      expect(api.listApprovals).toHaveBeenLastCalledWith({
        limit: 20,
        offset: 0,
        search: 'john.doe@example.com',
      }),
    );
    expect(window.location.href).not.toContain('john');
    expect(screen.queryByRole('button', { name: 'Export CSV' })).toBeNull();
    expect(document.body).toHaveTextContent(
      'The CSV file takes no search by e-mail: clear the filters to export.',
    );
    expect(JSON.stringify(api.approvalsExportUrl.mock.calls)).not.toContain(
      '@',
    );
    fireEvent.click(button('Clear filters'));
    expect(await findButton('Export CSV')).toBeInTheDocument();
    expect(screen.getByLabelText('Requester e-mail')).toHaveValue('');
  });

  it('says that no request waits for an unknown address, nothing of the account', async () => {
    await render(
      adminApi({
        listApprovals: jest.fn(async q =>
          approvalsPage(q.search ? [] : [PENDING]),
        ),
      }),
    );
    await findButton(/Open the request of/);
    searchFor('nobody@example.com');
    expect(
      await screen.findByText('No waiting request for this person'),
    ).toBeInTheDocument();
    expect(
      screen.getByText('Check the address, or clear the filters.'),
    ).toBeInTheDocument();
  });

  it('shows nothing of the former list while the search is read', async () => {
    await render(
      adminApi({
        listApprovals: jest.fn(async q =>
          q.search ? new Promise<never>(() => {}) : approvalsPage([PENDING]),
        ),
      }),
    );
    await findButton(/Open the request of/);
    searchFor('jane');
    expect(
      await screen.findByText('Loading the requests…'),
    ).toBeInTheDocument();
    expect(screen.queryByRole('listitem')).toBeNull();
  });
});

describe('the escalated requests view: a card', () => {
  it('keeps to the person, the reason, the check, the duration and the expiry', async () => {
    await render(
      adminApi({
        listApprovals: jest.fn(async () =>
          approvalsPage([approval({ previousRequests: 2 })]),
        ),
      }),
    );
    const card = await screen.findByRole('listitem');
    expect(
      within(card)
        .getAllByRole('term')
        .map(t => t.textContent),
    ).toEqual(['Reason:', 'Check:', 'Duration:', 'Expires:']);
    for (const text of [
      'john.doe@example.com',
      'I need it for a migration',
      'Refused by the eligibility rules',
      '1 month',
      '2030-03-17',
    ])
      expect(card).toHaveTextContent(text);
    expect(card).not.toHaveTextContent('No eligibility code is set');
    expect(card).not.toHaveTextContent('Earlier requests');
  });
});

describe('the escalated requests view: what the last review left', () => {
  it('reads the request again when a cancelled dialog had found it changed', async () => {
    // Whether a dialog was open each time the page moved the focus to the heading of the request.
    const moved: boolean[] = [];
    const focus = HTMLElement.prototype.focus;
    jest
      .spyOn(HTMLElement.prototype, 'focus')
      .mockImplementation(function spy(
        this: HTMLElement,
        options?: FocusOptions,
      ) {
        if (this.tagName === 'H2')
          moved.push(!!document.querySelector('[role="alertdialog"]'));
        focus.call(this, options);
      });
    let reads = 0;
    await open(
      adminApi({
        getApproval: jest.fn(async () =>
          ++reads === 1
            ? PENDING
            : approval({
                escalation: { ...PENDING.escalation, reason: 'Changed since' },
              }),
        ),
      }),
    );
    await openApprove();
    fireEvent.click(within(dialog()).getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByText('Changed since')).toBeInTheDocument();
    expect(reads).toBe(3);
    // Once at the load, once after the cancellation: never under an open dialog.
    expect(moved).toEqual([false, false]);
    jest.restoreAllMocks();
  });

  it('promises no extension of a license renewed since it was asked', async () => {
    const renewed = approval({
      renewal: {
        licenseEndsAt: '2030-04-01T00:00:00.000Z',
        renewedSince: true,
      },
    });
    await open(adminApi({ getApproval: jest.fn(async () => renewed) }));
    await openApprove();
    expect(document.body).toHaveTextContent(
      'the license was renewed since this was asked for: it runs out on 2030-04-01, and approving is refused. Reject the request.',
    );
    expect(document.body).not.toHaveTextContent('Approving extends');
  });

  it('sends one decision however the form is submitted', async () => {
    const api = adminApi({
      approveRequest: jest.fn(() => new Promise<never>(() => {})),
    });
    await open(api);
    await openApprove();
    const form = dialog().querySelector('form')!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    expect(api.approveRequest).toHaveBeenCalledTimes(1);
  });

  it('opens a confirmation on Cancel, and stays while the decision runs', async () => {
    await open(
      adminApi({
        approveRequest: jest.fn(() => new Promise<never>(() => {})),
      }),
    );
    const confirm = await openApprove();
    const cancel = within(dialog()).getByRole('button', { name: 'Cancel' });
    // react-aria waits for a frame before it focuses a dialog opened by a click without a pointer, as jsdom's are:
    // on a loaded machine the page's focus, on the heading, is still there when the dialog is ready.
    await waitFor(() => expect(cancel).toHaveFocus());
    fireEvent.click(confirm);
    expect(cancel).toBeDisabled();
    fireEvent.keyDown(dialog(), { key: 'Escape' });
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
  });
});
