import { renderInTestApp, TestApiProvider } from '@backstage/test-utils';
import type {
  MeStatus,
  Step,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import {
  GcaApiError,
  GcaLicenseManagerApi,
  gcaLicenseManagerApiRef,
} from '../api';
import { MyLicensePage } from './MyLicensePage';

const NOW = new Date('2030-03-10T09:00:00Z');

const steps = (states: Partial<Record<Step['id'], Step['state']>>): Step[] =>
  (
    [
      ['identity', 'Identity'],
      ['training', 'Training / policy attestation'],
      ['duration', 'License duration'],
      ['details', 'Usage details'],
      ['directory', 'Directory & eligibility check'],
      ['admin', 'Admin validation'],
      ['credentials', 'Project access'],
      ['license', 'License assignment'],
      ['email', 'Confirmation notification'],
    ] as const
  ).map(([id, label]) => ({ id, label, state: states[id] ?? 'todo' }));

function status(overrides: Partial<MeStatus> = {}): MeStatus {
  return {
    email: 'jane.doe@example.com',
    state: 'NEW_REQUEST',
    shadowMode: false,
    isAdmin: false,
    pool: {
      assigned: 7,
      total: 10,
      effectiveAvailable: 3,
      exhausted: false,
      nextPosition: 1,
    },
    steps: steps({ identity: 'active' }),
    counts: { requests: 0, rejections: 0 },
    rejections: [],
    previousLicenses: [],
    lastFailure: null,
    form: {
      durations: [
        { code: '1M', label: '1 month', days: 30 },
        { code: '3M', label: '3 months', days: 90 },
      ],
      defaultDuration: '1M',
      questions: [],
      trainingRequired: false,
      codeLabel: 'Job code',
      renewalWindowDays: 30,
    },
    links: {
      userGuide: 'https://docs.example.com/guide',
      ideSetupGuide: 'https://docs.example.com/ide',
      usagePolicy: '',
      help: '',
    },
    ...overrides,
  } as MeStatus;
}

function api(
  first: MeStatus | Error,
  more: Partial<GcaLicenseManagerApi> = {},
): jest.Mocked<GcaLicenseManagerApi> {
  const getStatus = jest.fn(async () => {
    if (first instanceof Error) throw first;
    return first;
  });
  return {
    getStatus,
    withdraw: jest.fn(),
    leaveQueue: jest.fn(),
    renew: jest.fn(),
    createRequest: jest.fn(),
    submit: jest.fn(),
    escalate: jest.fn(),
    ...more,
  } as any;
}

async function render(a: GcaLicenseManagerApi) {
  await renderInTestApp(
    <TestApiProvider apis={[[gcaLicenseManagerApiRef, a]]}>
      <MyLicensePage now={() => NOW} />
    </TestApiProvider>,
  );
  await screen.findByRole('heading', { name: 'My license' });
}

const LICENSE = {
  assignedAt: '2030-02-10T09:00:00Z',
  expiresAt: '2030-04-09T09:00:00Z',
  lastUsageAt: null,
  idleRemovalAt: '2030-03-17T09:00:00Z',
  adminReserved: false,
  durationCode: '3M',
  renewable: false,
  renewalOpensAt: '2030-03-10T09:00:00Z',
  credentials: 'OK' as const,
};

/** The library's select is a button that opens a list, not a `<select>`. */
const select = (label: string) =>
  // test: label is a literal of the test
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
  screen.getByRole('button', { name: new RegExp(label) });

function choose(label: string, option: string) {
  fireEvent.click(select(label));
  fireEvent.click(screen.getByRole('option', { name: option }));
}

// Issue #18, spec §4.1-4.3: every state renders from the API state, the frontend holds no rule.
describe('MyLicensePage', () => {
  it('shows the pool counters to everyone and the shadow badge only when the API says so', async () => {
    await render(api(status({ shadowMode: true, isAdmin: true })));
    expect(screen.getByText('7 / 10 seats assigned')).toBeInTheDocument();
    expect(screen.getByText('Shadow mode')).toBeInTheDocument();
  });

  it('hides the shadow badge when the API reports it off (non-admins always get false)', async () => {
    await render(api(status({ shadowMode: false })));
    expect(screen.queryByText('Shadow mode')).not.toBeInTheDocument();
  });

  // Review LOT-002 finding 4 (surviving mutant): an empty link is hidden (#18 error behaviour), a configured one shown.
  it('hides a link configured empty and shows the configured ones', async () => {
    await render(
      api(
        status({
          links: {
            userGuide: 'https://docs.example.com/guide',
            help: '',
            support: '',
          },
        }),
      ),
    );
    expect(screen.getByRole('link', { name: 'User guide' })).toHaveAttribute(
      'href',
      'https://docs.example.com/guide',
    );
    expect(screen.queryByRole('link', { name: 'Help' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Support' })).toBeNull();
    expect(screen.queryByText('Help')).toBeNull();
  });

  it('says so when the pool counters are unknown', async () => {
    await render(api(status({ pool: null })));
    expect(screen.getByText('Seat counters unavailable')).toBeInTheDocument();
  });

  it('renders the 9 steps with their state as text, not only as a colour', async () => {
    await render(
      api(
        status({
          steps: steps({
            identity: 'ok',
            directory: 'ko',
            admin: 'skipped',
          }).map(s =>
            s.id === 'directory' ? { ...s, hint: 'Code not allowed' } : s,
          ),
        }),
      ),
    );
    const tracker = screen.getByRole('list', { name: 'Request progress' });
    const items = Array.from(tracker.querySelectorAll('li'));
    expect(items).toHaveLength(9);
    expect(items[0]).toHaveTextContent('Identity');
    expect(items[0]).toHaveTextContent('Done');
    expect(items[4]).toHaveTextContent('Blocked');
    expect(items[4]).toHaveTextContent('Code not allowed');
    expect(items[5]).toHaveTextContent('Skipped');
  });

  it('ACTIVE: dates, countdown, last usage, idle removal, credentials, links, renewal date', async () => {
    await render(
      api(
        status({
          state: 'ACTIVE',
          activeLicense: {
            assignedAt: '2030-02-10T09:00:00Z',
            expiresAt: '2030-04-09T09:00:00Z',
            lastUsageAt: null,
            idleRemovalAt: '2030-03-17T09:00:00Z',
            adminReserved: false,
            durationCode: '3M',
            renewable: false,
            renewalOpensAt: '2030-03-10T09:00:00Z',
            credentials: 'MISSING',
          },
        }),
      ),
    );
    expect(screen.getByText('2030-02-10')).toBeInTheDocument();
    expect(screen.getByText('2030-04-09 (in 30 days)')).toBeInTheDocument();
    expect(screen.getByText('No usage recorded yet')).toBeInTheDocument();
    expect(screen.getByText('2030-03-17')).toBeInTheDocument();
    expect(
      within(
        screen.getByRole('region', { name: 'Your license is active' }),
      ).getByText('Project access'),
    ).toBeInTheDocument();
    expect(screen.getByText('Missing')).toBeInTheDocument();
    expect(
      screen.getByRole('link', { name: 'IDE setup guide' }),
    ).toHaveAttribute('href', 'https://docs.example.com/ide');
    // An empty link is hidden.
    expect(
      screen.queryByRole('link', { name: 'Usage policy' }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByText('Renewal opens on 2030-03-10.'),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /Renew/ }),
    ).not.toBeInTheDocument();
  });

  it('ACTIVE: an admin reservation is never reclaimed; renewal sends the chosen duration then reloads', async () => {
    const renew = jest.fn(async () => ({
      requestId: 9,
      outcome: 'RENEWED' as const,
      message: 'Renewed.',
    }));
    const a = api(
      status({
        state: 'ACTIVE',
        activeLicense: {
          assignedAt: '2030-02-10T09:00:00Z',
          expiresAt: '2030-03-20T09:00:00Z',
          lastUsageAt: '2030-03-09T09:00:00Z',
          idleRemovalAt: null,
          adminReserved: true,
          durationCode: '1M',
          renewable: true,
          renewalOpensAt: '2030-02-18T09:00:00Z',
          credentials: 'OK',
        },
      }),
      { renew },
    );
    await render(a);
    expect(
      screen.getByText(
        'Reserved by an administrator: never removed for inactivity',
      ),
    ).toBeInTheDocument();
    choose('Renewal duration', '3 months');
    fireEvent.click(screen.getByRole('button', { name: 'Renew' }));
    await waitFor(() => expect(renew).toHaveBeenCalledWith({ duration: '3M' }));
    await screen.findByText('Renewed.');
    expect(a.getStatus).toHaveBeenCalledTimes(2);
  });

  // Issue #95: the refusal, the escalation and the outcome of a renewal, within the Active state.
  describe('ACTIVE: a renewal that was not accepted at once', () => {
    const UNTIL = 'Your license is unchanged: it ends on 2030-03-20.';
    const asked = {
      id: 12,
      status: 'DIRECTORY_KO' as const,
      createdAt: '2030-03-09T09:00:00Z',
      durationCode: '3M',
      answers: {},
      trainingAck: false,
      dirReasonCode: 'CODE_NOT_ALLOWED',
      dirReason: 'Your eligibility code is not in the list.',
      canEscalate: true,
      escalationBlocked: null,
      escalation: null,
      failureReason: null,
      decidedAt: null,
      decidedBy: null,
      decisionReason: null,
    };
    type Renewal = NonNullable<
      NonNullable<MeStatus['activeLicense']>['renewalRequest']
    >;
    const active = (renewalRequest: Partial<Renewal>) =>
      status({
        state: 'ACTIVE',
        activeLicense: {
          ...LICENSE,
          expiresAt: '2030-03-20T09:00:00Z',
          renewable: true,
          renewalRequest: {
            ...asked,
            outcome: 'REFUSED',
            ...renewalRequest,
          },
        },
      });
    const button = (name: string) => screen.queryByRole('button', { name });

    it('refused: the reason, the escalation form, and the license unchanged', async () => {
      const escalate = jest.fn(async () => ({
        requestId: 12,
        outcome: 'PENDING_ADMIN' as const,
        message: 'Sent.',
      }));
      await render(api(active({}), { escalate }));
      expect(
        screen.getByText('Your renewal was not accepted automatically'),
      ).toBeInTheDocument();
      expect(screen.getByText(asked.dirReason)).toBeInTheDocument();
      expect(screen.getByText(UNTIL)).toBeInTheDocument();
      expect(
        screen.getByText('For support: CODE_NOT_ALLOWED'),
      ).toBeInTheDocument();
      expect(button('Renew')).toBeInTheDocument();
      fireEvent.change(screen.getByLabelText(/Organizational unit/), {
        target: { value: 'Unit A' },
      });
      fireEvent.change(screen.getByLabelText(/^Project/), {
        target: { value: 'Project B' },
      });
      fireEvent.change(screen.getByLabelText(/Justification/), {
        target: { value: 'I still need it for the migration' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Escalate' }));
      await waitFor(() =>
        expect(escalate).toHaveBeenCalledWith(12, {
          orgUnit: 'Unit A',
          project: 'Project B',
          reason: 'I still need it for the migration',
        }),
      );
    });

    it('refused for a person the directory no longer has: no escalation', async () => {
      await render(
        api(active({ canEscalate: false, escalationBlocked: 'record' })),
      );
      expect(button('Escalate')).toBeNull();
      expect(
        screen.getByText(/Have your directory record corrected/),
      ).toBeInTheDocument();
    });

    it('refused: can be withdrawn', async () => {
      const withdraw = jest.fn(async () => ({
        requestId: 12,
        outcome: 'ABANDONED' as const,
        message: 'Closed.',
      }));
      await render(api(active({}), { withdraw }));
      fireEvent.click(
        screen.getByRole('button', { name: 'Withdraw the renewal request' }),
      );
      await waitFor(() => expect(withdraw).toHaveBeenCalledWith(12));
    });

    it('waiting for an administrator: no second attempt', async () => {
      await render(
        api(
          active({
            outcome: 'PENDING_ADMIN',
            status: 'PENDING_ADMIN',
            escalation: {
              orgUnit: 'Unit A',
              project: 'Project B',
              reason: 'Still needed',
            },
          }),
        ),
      );
      expect(
        screen.getByText('Your renewal is waiting for an administrator'),
      ).toBeInTheDocument();
      expect(screen.getByText(UNTIL)).toBeInTheDocument();
      expect(screen.getByText('Still needed')).toBeInTheDocument();
      expect(button('Renew')).toBeNull();
      expect(button('Escalate')).toBeNull();
    });

    it.each([
      [
        'REJECTED' as const,
        'An administrator rejected your renewal',
        { decidedBy: 'alice@example.com', decisionReason: 'Not this year' },
        ['alice@example.com: Not this year'],
      ],
      [
        'EXPIRED' as const,
        'No administrator decided on your renewal in time',
        {},
        [],
      ],
    ])(
      '%s: the outcome, the license unchanged',
      async (outcome, title, decided, also) => {
        await render(api(active({ outcome, status: outcome, ...decided })));
        for (const text of [title, UNTIL, ...also])
          expect(screen.getByText(text)).toBeInTheDocument();
        expect(button('Renew')).toBeInTheDocument();
      },
    );

    it('approved: who approved it', async () => {
      await render(
        api(
          active({
            outcome: 'APPROVED',
            status: 'ASSIGNED',
            decidedBy: 'alice@example.com',
          }),
        ),
      );
      expect(
        screen.getByText(
          'Your renewal was approved by alice@example.com: your license now ends on 2030-03-20.',
        ),
      ).toBeInTheDocument();
    });
  });

  it.each([
    ['OK', 'Present', /There is nothing to do\./],
    [
      'MISSING',
      'Missing',
      /does not have all the access.*Contact support to have it granted\./,
    ],
    ['UNKNOWN', 'Unknown', /could not be checked.*try again later/],
  ] as const)(
    'project access %s: a plain sentence says what the person can do',
    async (credentials, chip, sentence) => {
      await render(
        api(
          status({
            state: 'ACTIVE',
            activeLicense: { ...LICENSE, credentials },
          }),
        ),
      );
      expect(screen.getByText(chip)).toBeInTheDocument();
      expect(screen.getByText(sentence)).toBeInTheDocument();
    },
  );

  it('project access not managed by the portal: claims nothing about the access', async () => {
    await render(
      api(
        status({
          state: 'ACTIVE',
          activeLicense: {
            ...LICENSE,
            credentials: 'OK',
            credentialsManaged: false,
          },
        }),
      ),
    );
    expect(screen.getByText('Not checked')).toBeInTheDocument();
    expect(
      screen.getByText(
        /This portal does not manage the project access.*contact support\./,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText('Present')).not.toBeInTheDocument();
    expect(screen.queryByText(/has the access/)).not.toBeInTheDocument();
  });

  it.each([
    ['CREDENTIALS', 'Project access'],
    ['NOTIFICATION', 'Confirmation notification'],
    ['SOMETHING_NEW', 'SOMETHING_NEW'],
  ])('BUFFERED: the failing stage %s reads %s', async (stage, label) => {
    await render(
      api(
        status({
          state: 'BUFFERED',
          buffer: {
            stage,
            attempts: 1,
            createdAt: '2030-03-10T08:00:00Z',
            position: 1,
            total: 1,
          },
        }),
      ),
    );
    const frame = within(
      screen.getByRole('region', { name: 'Your request is being completed' }),
    );
    expect(frame.getByText(label)).toBeInTheDocument();
  });

  it('a duration no longer offered keeps its code', async () => {
    await render(
      api(
        status({
          state: 'PENDING_ADMIN',
          request: {
            id: 1,
            status: 'PENDING_ADMIN',
            createdAt: '2030-03-09T08:00:00Z',
            durationCode: '2Y',
            answers: {},
            trainingAck: true,
            dirReasonCode: null,
            dirReason: null,
            escalation: null,
            failureReason: null,
          },
        }),
      ),
    );
    expect(screen.getByText('2Y')).toBeInTheDocument();
  });

  it('shows the labels of durations and questions, never their raw codes', async () => {
    await render(
      api(
        status({
          state: 'PENDING_ADMIN',
          form: {
            ...status().form,
            questions: [
              {
                id: 'cost-center',
                label: 'Cost center',
                type: 'text',
                required: false,
              },
            ],
          },
          previousLicenses: [
            {
              assignedAt: '2029-10-01T09:00:00Z',
              endedAt: '2029-12-30T09:00:00Z',
              durationCode: '3M',
              endReason: 'EXPIRED',
            },
          ],
          request: {
            id: 5,
            status: 'PENDING_ADMIN',
            createdAt: '2030-03-08T09:00:00Z',
            durationCode: '1M',
            answers: { 'cost-center': 'R&D', retired: 'kept' },
            trainingAck: true,
            dirReasonCode: null,
            dirReason: null,
            escalation: null,
            failureReason: null,
          },
        }),
      ),
    );
    const frame = within(
      screen.getByRole('region', { name: 'Waiting for an administrator' }),
    );
    expect(frame.getByText('1 month')).toBeInTheDocument();
    expect(frame.getByText('Cost center')).toBeInTheDocument();
    // A question no longer configured keeps its id: nothing else names it.
    expect(frame.getByText('retired')).toBeInTheDocument();
    expect(screen.queryByText('1M')).toBeNull();
    expect(screen.queryByText('cost-center')).toBeNull();
    const history = screen.getByRole('grid', { name: 'Previous licenses' });
    expect(history).toHaveTextContent('3 months');
    expect(history).not.toHaveTextContent('3M');
  });

  // The library's `Select` only prints "(Required)": the plugin checks the choice itself.
  describe('required fields', () => {
    const team = {
      id: 'team',
      label: 'Team',
      type: 'select',
      required: true,
      options: ['Data', 'Web'],
    } as const;
    const project = {
      id: 'project',
      label: 'Project',
      type: 'text',
      required: true,
    } as const;
    const withQuestions = (...questions: object[]) =>
      status({ form: { ...status().form, questions } as any });
    const check = () =>
      fireEvent.click(
        screen.getByRole('button', { name: 'Check my eligibility' }),
      );

    it('a choice left empty is not sent: message at the field, which takes the focus', async () => {
      const createRequest = jest.fn(async () => ({
        requestId: 5,
        outcome: 'DRAFT' as const,
        message: 'Validated.',
      }));
      await render(api(withQuestions(team), { createRequest }));
      check();
      await waitFor(() => expect(select('Team')).toHaveFocus());
      expect(select('Team')).toHaveAccessibleDescription(/Choose an answer\./);
      expect(screen.getByText('Choose an answer.')).toBeInTheDocument();
      expect(createRequest).not.toHaveBeenCalled();
      choose('Team', 'Web');
      expect(screen.queryByText('Choose an answer.')).toBeNull();
      check();
      await screen.findByText('Validated.');
      expect(createRequest).toHaveBeenCalledWith({
        trainingAck: false,
        duration: '1M',
        answers: { team: 'Web' },
      });
    });

    it.each([
      ['text first', [project, team]],
      ['choice first', [team, project]],
    ])('the first field in error takes the focus (%s)', async (_, order) => {
      const a = api(withQuestions(...order));
      await render(a);
      check();
      const first = () =>
        order[0] === team ? select('Team') : screen.getByLabelText(/^Project/);
      await waitFor(() => expect(first()).toHaveFocus());
      expect(screen.getByText('Choose an answer.')).toBeInTheDocument();
      expect(a.createRequest).not.toHaveBeenCalled();
    });

    it('an optional choice left empty does not block', async () => {
      const createRequest = jest.fn(async () => ({
        requestId: 5,
        outcome: 'DRAFT' as const,
        message: 'Validated.',
      }));
      await render(
        api(withQuestions({ ...team, required: false }), { createRequest }),
      );
      check();
      await screen.findByText('Validated.');
    });

    it('a duration no longer offered is not sent with a renewal', async () => {
      const a = api(
        status({
          state: 'ACTIVE',
          activeLicense: {
            ...LICENSE,
            durationCode: '12M',
            renewable: true,
          },
        }),
      );
      await render(a);
      fireEvent.click(screen.getByRole('button', { name: 'Renew' }));
      await waitFor(() => expect(select('Renewal duration')).toHaveFocus());
      expect(screen.getByText('Choose an answer.')).toBeInTheDocument();
      expect(a.renew).not.toHaveBeenCalled();
    });

    it('an escalation without a justification is not sent', async () => {
      const a = api(
        status({
          state: 'DIRECTORY_KO',
          request: {
            id: 5,
            status: 'DIRECTORY_KO',
            createdAt: '2030-03-10T08:00:00Z',
            durationCode: '1M',
            answers: {},
            trainingAck: false,
            dirReasonCode: 'CODE_MISSING',
            dirReason: 'No eligibility code is set on your directory profile.',
            escalation: null,
            failureReason: null,
          },
        }),
      );
      await render(a);
      fireEvent.change(screen.getByLabelText(/^Organizational unit/), {
        target: { value: 'Platform' },
      });
      fireEvent.change(screen.getByLabelText(/^Project/), {
        target: { value: 'Billing' },
      });
      fireEvent.click(screen.getByRole('button', { name: 'Escalate' }));
      await waitFor(() =>
        expect(screen.getByLabelText(/^Justification/)).toHaveFocus(),
      );
      expect(screen.getByLabelText(/^Justification/)).toBeRequired();
      expect(a.escalate).not.toHaveBeenCalled();
    });
  });

  it('BUFFERED: stage, attempts, priority position and the wait message', async () => {
    await render(
      api(
        status({
          state: 'BUFFERED',
          buffer: {
            stage: 'LICENSE',
            attempts: 3,
            createdAt: '2030-03-10T08:00:00Z',
            position: 1,
            total: 2,
          },
        }),
      ),
    );
    expect(
      screen.getByText(
        'Priority assignment in progress — check back in ~10 minutes.',
      ),
    ).toBeInTheDocument();
    const frame = within(
      screen.getByRole('region', { name: 'Your request is being completed' }),
    );
    expect(frame.getByText('License assignment')).toBeInTheDocument();
    expect(frame.getByText('3')).toBeInTheDocument();
    expect(frame.getByText('#1 of 2')).toBeInTheDocument();
  });

  it('PENDING_ADMIN: the submitted request and the justification, read-only', async () => {
    await render(
      api(
        status({
          state: 'PENDING_ADMIN',
          counts: { requests: 3, rejections: 1 },
          request: {
            id: 5,
            status: 'PENDING_ADMIN',
            createdAt: '2030-03-08T09:00:00Z',
            durationCode: '3M',
            answers: { project: 'Billing revamp' },
            trainingAck: true,
            dirReasonCode: 'CODE_NOT_ALLOWED',
            dirReason: 'Your job code is not in the allowlist.',
            escalation: {
              orgUnit: 'Platform',
              project: 'Billing revamp',
              reason: 'I maintain the billing services.',
            },
            failureReason: null,
          },
        }),
      ),
    );
    expect(
      screen.getByText('Waiting for an administrator'),
    ).toBeInTheDocument();
    expect(
      screen.getByText('I maintain the billing services.'),
    ).toBeInTheDocument();
    expect(screen.getByText('3 requests, 1 rejection')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('REJECTED: the past rejections with their reasons', async () => {
    await render(
      api(
        status({
          state: 'REJECTED',
          rejections: [
            {
              decidedAt: '2030-03-01T09:00:00Z',
              escalationReason: 'Please',
              decidedBy: 'admin@example.com',
              reason: 'Not this quarter',
            },
          ],
        }),
      ),
    );
    const table = screen.getByRole('grid', { name: 'Past rejections' });
    expect(table).toHaveTextContent('Not this quarter');
    expect(table).toHaveTextContent('admin@example.com');
  });

  it('WAITING_LIST: live position, and leaving the list reloads the state', async () => {
    const leaveQueue = jest.fn(async () => ({
      requestId: 5,
      outcome: 'LEFT_QUEUE' as const,
      message: 'You left the waiting list.',
    }));
    const a = api(
      status({
        state: 'WAITING_LIST',
        queue: {
          position: 2,
          total: 5,
          enqueuedAt: '2030-03-09T09:00:00Z',
          requestedAt: '2030-03-09T08:00:00Z',
        },
      }),
      { leaveQueue },
    );
    await render(a);
    expect(screen.getByText('Pool exhausted')).toBeInTheDocument();
    expect(screen.getByText('#2 of 5')).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole('button', { name: 'Leave the waiting list' }),
    );
    await screen.findByText('You left the waiting list.');
    expect(leaveQueue).toHaveBeenCalled();
    expect(a.getStatus).toHaveBeenCalledTimes(2);
  });

  it('DIRECTORY_KO: the exact reason, and withdrawing the request', async () => {
    const withdraw = jest.fn(async () => ({
      requestId: 5,
      outcome: 'ABANDONED' as const,
      message: 'Request withdrawn.',
    }));
    await render(
      api(
        status({
          state: 'DIRECTORY_KO',
          request: {
            id: 5,
            status: 'DRAFT',
            createdAt: '2030-03-10T08:00:00Z',
            durationCode: '1M',
            answers: {},
            trainingAck: false,
            dirReasonCode: 'CODE_NOT_ALLOWED',
            dirReason: 'Your job code is not in the allowlist.',
            escalation: null,
            failureReason: null,
          },
        }),
        { withdraw },
      ),
    );
    expect(
      screen.getByText('Your job code is not in the allowlist.'),
    ).toBeInTheDocument();
    expect(
      screen.getByText('For support: CODE_NOT_ALLOWED'),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Withdraw' }));
    await screen.findByText('Request withdrawn.');
    expect(withdraw).toHaveBeenCalledWith(5);
  });

  it('NEW_REQUEST: the pool-exhausted warning with the position, the last failure and the previous licenses', async () => {
    await render(
      api(
        status({
          state: 'NEW_REQUEST',
          pool: {
            assigned: 10,
            total: 10,
            effectiveAvailable: 0,
            exhausted: true,
            nextPosition: 4,
          },
          lastFailure: 'Google did not answer.',
          previousLicenses: [
            {
              assignedAt: '2029-10-01T09:00:00Z',
              endedAt: '2029-12-30T09:00:00Z',
              durationCode: '3M',
              endReason: 'EXTERNAL_REMOVAL',
            },
          ],
        }),
      ),
    );
    expect(
      screen.getByText(
        'Pool exhausted — your request will join the waiting list at position #4.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByText('Google did not answer.')).toBeInTheDocument();
    expect(
      screen.getByRole('grid', { name: 'Previous licenses' }),
    ).toHaveTextContent('Removed outside portal');
  });

  it('shows the error code and a retry on a backend error, never a blank page', async () => {
    const a = api(new GcaApiError('INTERNAL', 'boom', 500));
    await renderInTestApp(
      <TestApiProvider apis={[[gcaLicenseManagerApiRef, a]]}>
        <MyLicensePage now={() => NOW} />
      </TestApiProvider>,
    );
    expect(await screen.findByRole('alert')).toHaveTextContent('INTERNAL');
    a.getStatus.mockResolvedValueOnce(status());
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByText('7 / 10 seats assigned');
  });

  describe('the request wizard (New request)', () => {
    const result = (outcome: string, message: string) =>
      jest.fn(async () => ({ requestId: 5, outcome, message } as any));

    it('asks for the training, the duration and the usage details, then runs the directory check', async () => {
      const createRequest = result(
        'DRAFT',
        'The directory validated your request: you can submit it.',
      );
      const a = api(
        status({
          links: { training: 'https://learn.example.com/gca' },
          form: {
            ...status().form,
            trainingRequired: true,
            questions: [
              {
                id: 'project',
                label: 'Project',
                type: 'text',
                required: true,
                maxLength: 80,
              },
              {
                id: 'ide',
                label: 'IDE',
                type: 'select',
                required: false,
                options: ['VS Code', 'IntelliJ'],
              },
            ],
          },
        }),
        { createRequest },
      );
      await render(a);
      expect(
        screen.getByText('Signed in as jane.doe@example.com'),
      ).toBeInTheDocument();
      expect(screen.getByRole('link', { name: 'Training' })).toHaveAttribute(
        'href',
        'https://learn.example.com/gca',
      );
      const check = screen.getByRole('button', {
        name: 'Check my eligibility',
      });
      // The training blocks the request until it is confirmed (spec §4.2, step 2).
      expect(check).toBeDisabled();
      fireEvent.click(
        screen.getByLabelText('I completed the required training'),
      );
      choose('License duration', '3 months');
      fireEvent.change(screen.getByLabelText(/^Project/), {
        target: { value: 'Billing revamp' },
      });
      choose('IDE', 'IntelliJ');
      expect(screen.getByLabelText(/^Project/)).toBeRequired();
      fireEvent.click(check);
      await screen.findByText(
        'The directory validated your request: you can submit it.',
      );
      expect(createRequest).toHaveBeenCalledWith({
        trainingAck: true,
        duration: '3M',
        answers: { project: 'Billing revamp', ide: 'IntelliJ' },
      });
      expect(a.getStatus).toHaveBeenCalledTimes(2);
    });

    it('shows the error code the backend returns for a refused request', async () => {
      const createRequest = jest.fn(async () => {
        throw new GcaApiError(
          'INVALID_REQUEST',
          'Project: an answer is required.',
          400,
        );
      });
      await render(api(status(), { createRequest }));
      fireEvent.click(
        screen.getByRole('button', { name: 'Check my eligibility' }),
      );
      expect(await screen.findByRole('alert')).toHaveTextContent(
        'INVALID_REQUEST',
      );
    });

    it('submits a request the directory validated, or withdraws it', async () => {
      const submit = result('QUEUED', 'You are #2 on the waiting list.');
      const a = api(
        status({
          request: {
            id: 5,
            status: 'DRAFT',
            createdAt: '2030-03-10T08:00:00Z',
            durationCode: '1M',
            answers: {},
            trainingAck: false,
            dirReasonCode: null,
            dirReason: null,
            dirOutcome: 'OK',
            dirValidUntil: '2030-03-10T09:30:00Z',
            escalation: null,
            failureReason: null,
          },
        }),
        { submit },
      );
      await render(a);
      expect(
        screen.queryByRole('button', { name: 'Check my eligibility' }),
      ).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Withdraw' })).toBeEnabled();
      fireEvent.click(
        screen.getByRole('button', { name: 'Submit my request' }),
      );
      await screen.findByText('You are #2 on the waiting list.');
      expect(submit).toHaveBeenCalledWith(5);
    });
  });

  // Review LOT-002 finding 2: a draft the directory could not check, or whose validation expired, is checked again
  // from its own answers; it never offers a Submit the backend refuses.
  describe('a draft that is not (or no longer) validated', () => {
    const draft = (more: object) =>
      status({
        form: { ...status().form, durations: status().form.durations },
        request: {
          id: 6,
          status: 'DRAFT',
          createdAt: '2030-03-10T08:00:00Z',
          durationCode: '3M',
          answers: {},
          trainingAck: false,
          dirReasonCode: null,
          dirReason: null,
          escalation: null,
          failureReason: null,
          ...more,
        } as any,
      });

    it('directory unavailable: the reason, the check again from the same answers, withdraw', async () => {
      const createRequest = jest.fn(async () => ({
        requestId: 6,
        outcome: 'DRAFT' as const,
        message: 'The directory validated your request.',
      }));
      const a = api(
        draft({
          dirOutcome: 'TECHNICAL_KO',
          dirValidUntil: null,
          dirReason: 'The enterprise directory is unavailable.',
        }),
        { createRequest },
      );
      await render(a);
      expect(
        screen.getByText('The enterprise directory is unavailable.'),
      ).toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: 'Submit my request' }),
      ).not.toBeInTheDocument();
      expect(screen.queryByText(/validated your request/)).toBeNull();
      expect(select('License duration')).toHaveTextContent('3 months');
      expect(screen.getByRole('button', { name: 'Withdraw' })).toBeEnabled();
      fireEvent.click(
        screen.getByRole('button', { name: 'Check my eligibility' }),
      );
      await screen.findByText('The directory validated your request.');
      expect(createRequest).toHaveBeenCalledWith({
        trainingAck: false,
        duration: '3M',
        answers: {},
      });
    });

    it('validation expired: says so and offers the check again', async () => {
      await render(
        api(draft({ dirOutcome: 'OK', dirValidUntil: '2030-03-10T08:59:00Z' })),
      );
      expect(screen.getByText(/validation has expired/)).toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: 'Submit my request' }),
      ).not.toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: 'Check my eligibility' }),
      ).toBeEnabled();
    });
  });

  // Review LOT-002 finding 10 (#18 DoD): no second click while an action runs, and the result gets the focus.
  it('disables every control while an action runs, then moves the focus to its result', async () => {
    let finish: (v: unknown) => void = () => undefined;
    const submit = jest.fn(
      () =>
        new Promise(res => {
          finish = res;
        }),
    );
    const a = api(
      status({
        request: {
          id: 5,
          status: 'DRAFT',
          createdAt: '2030-03-10T08:00:00Z',
          durationCode: '1M',
          answers: {},
          trainingAck: false,
          dirReasonCode: null,
          dirReason: null,
          dirOutcome: 'OK',
          dirValidUntil: '2030-03-10T09:30:00Z',
          escalation: null,
          failureReason: null,
        },
      }),
      { submit: submit as any },
    );
    await render(a);
    fireEvent.click(screen.getByRole('button', { name: 'Submit my request' }));
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'Submit my request' }),
      ).toBeDisabled(),
    );
    expect(screen.getByRole('button', { name: 'Withdraw' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Submit my request' }));
    expect(submit).toHaveBeenCalledTimes(1);
    finish({
      requestId: 5,
      outcome: 'QUEUED',
      message: 'You are #2 on the waiting list.',
    });
    const notice = await screen.findByText('You are #2 on the waiting list.');
    await waitFor(() =>
      expect(notice.closest('[role="status"]')).toHaveFocus(),
    );
    expect(screen.getByRole('button', { name: 'Withdraw' })).toBeEnabled();
  });

  it('moves the focus to the error of a failed action', async () => {
    const withdraw = jest.fn(async () => {
      throw new GcaApiError('CONFLICT', 'Already closed.', 409);
    });
    await render(
      api(
        status({
          request: {
            id: 5,
            status: 'DRAFT',
            createdAt: '2030-03-10T08:00:00Z',
            durationCode: '1M',
            answers: {},
            trainingAck: false,
            dirReasonCode: null,
            dirReason: null,
            dirOutcome: 'OK',
            dirValidUntil: '2030-03-10T09:30:00Z',
            escalation: null,
            failureReason: null,
          },
        }),
        { withdraw },
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Withdraw' }));
    const alert = await screen.findByText(/The action failed \(CONFLICT\)/);
    await waitFor(() => expect(alert.closest('[role="alert"]')).toHaveFocus());
  });

  const validated = () =>
    status({
      request: {
        id: 5,
        status: 'DRAFT',
        createdAt: '2030-03-10T08:00:00Z',
        durationCode: '1M',
        answers: {},
        trainingAck: false,
        dirReasonCode: null,
        dirReason: null,
        dirOutcome: 'OK',
        dirValidUntil: '2030-03-10T09:30:00Z',
        escalation: null,
        failureReason: null,
      },
    });
  const failing = (failure: Error, then?: () => Promise<MeStatus>) => {
    let called = false;
    return api(validated(), {
      getStatus: jest.fn(async () => (called && then ? then() : validated())),
      submit: jest.fn(async () => {
        called = true;
        throw failure;
      }),
    });
  };
  const submitDraft = async () =>
    fireEvent.click(
      await screen.findByRole('button', { name: 'Submit my request' }),
    );

  it.each([
    new GcaApiError('HTTP_503', 'Service Unavailable', 503),
    new GcaApiError('INTERNAL', 'Internal error', 500),
    new GcaApiError('NETWORK', 'Failed to fetch'),
  ])(
    'says it does not know after %s, and reads the status again',
    async failure => {
      await render(failing(failure));
      await submitDraft();
      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(
        `We do not know whether your action was done (${failure.code}).`,
      );
      await waitFor(() =>
        expect(alert).toHaveTextContent('what is recorded now'),
      );
      expect(document.body).not.toHaveTextContent('The action failed');
    },
  );

  it('shows nothing of the old state while the status is read again', async () => {
    await render(
      failing(
        new GcaApiError('NETWORK', 'cut'),
        () => new Promise<never>(() => {}),
      ),
    );
    await submitDraft();
    expect(
      await screen.findByText('Reading your license status again…'),
    ).toHaveAttribute('aria-busy', 'true');
    expect(
      screen.queryByRole('button', { name: 'Submit my request' }),
    ).toBeNull();
  });

  it('keeps saying it does not know when the status cannot be read again', async () => {
    await render(
      failing(new GcaApiError('NETWORK', 'cut'), async () => {
        throw new GcaApiError('NETWORK', 'Failed to fetch');
      }),
    );
    await submitDraft();
    await screen.findByRole('button', { name: 'Retry' });
    expect(document.body).toHaveTextContent(
      'We do not know whether your action was done',
    );
    expect(document.body).toHaveTextContent('It could not be read again');
  });

  it('DIRECTORY_KO: no escalation when the server rules it out, a new check instead', async () => {
    await render(
      api(
        status({
          state: 'DIRECTORY_KO',
          request: {
            id: 5,
            status: 'DIRECTORY_KO',
            createdAt: '2030-03-10T08:00:00Z',
            durationCode: '1M',
            answers: {},
            trainingAck: false,
            dirReasonCode: 'CODE_NOT_ALLOWED',
            dirReason: 'Your account status is inactive.',
            canEscalate: false,
            escalation: null,
            failureReason: null,
          },
        }),
      ),
    );
    expect(
      screen.getByText(/Have your directory record corrected/),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Escalate' })).toBeNull();
    expect(
      screen.getByRole('button', { name: 'Withdraw' }),
    ).toBeInTheDocument();
  });

  it('DIRECTORY_KO: a check that cannot be used anymore asks for a new one, not for a corrected record', async () => {
    await render(
      api(
        status({
          state: 'DIRECTORY_KO',
          request: {
            id: 5,
            status: 'DIRECTORY_KO',
            createdAt: '2030-03-10T08:00:00Z',
            durationCode: '1M',
            answers: {},
            trainingAck: false,
            dirReasonCode: 'CODE_NOT_ALLOWED',
            dirReason: 'Your account status is inactive.',
            canEscalate: false,
            escalationBlocked: 'new-check',
            escalation: null,
            failureReason: null,
          },
        }),
      ),
    );
    expect(
      screen.getByText(/the last check cannot be used anymore/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/directory record corrected/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Escalate' })).toBeNull();
    expect(
      screen.getByRole('button', { name: 'Withdraw' }),
    ).toBeInTheDocument();
  });

  it('DIRECTORY_KO: escalates with the organizational unit, the project and the justification', async () => {
    const escalate = jest.fn(async () => ({
      requestId: 5,
      outcome: 'PENDING_ADMIN' as const,
      message: 'Sent to the administrators.',
    }));
    await render(
      api(
        status({
          state: 'DIRECTORY_KO',
          request: {
            ...{
              id: 5,
              status: 'DRAFT',
              createdAt: '2030-03-10T08:00:00Z',
              durationCode: '1M',
              answers: {},
              trainingAck: false,
              dirReasonCode: null,
              dirReason: null,
              escalation: null,
              failureReason: null,
            },
            status: 'DIRECTORY_KO',
            dirReasonCode: 'CODE_NOT_ALLOWED',
            dirReason: 'Your job code is not in the allowlist.',
          },
        }),
        { escalate },
      ),
    );
    fireEvent.change(screen.getByLabelText(/^Organizational unit/), {
      target: { value: 'Platform' },
    });
    fireEvent.change(screen.getByLabelText(/^Project/), {
      target: { value: 'Billing revamp' },
    });
    const reason = screen.getByLabelText(/^Justification/);
    expect(reason).toHaveAttribute('minLength', '10');
    expect(reason).toHaveAttribute('maxLength', '1000');
    fireEvent.change(reason, {
      target: { value: 'I maintain the billing services.' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Escalate' }));
    await screen.findByText('Sent to the administrators.');
    expect(escalate).toHaveBeenCalledWith(5, {
      orgUnit: 'Platform',
      project: 'Billing revamp',
      reason: 'I maintain the billing services.',
    });
  });

  it('REJECTED: a new request starts from the previous answers', async () => {
    const createRequest = jest.fn(async () => ({
      requestId: 6,
      outcome: 'DRAFT' as const,
      message: 'Validated.',
    }));
    await render(
      api(
        status({
          state: 'REJECTED',
          form: {
            ...status().form,
            questions: [
              { id: 'project', label: 'Project', type: 'text', required: true },
            ],
          },
          request: {
            id: 5,
            status: 'REJECTED',
            createdAt: '2030-03-01T08:00:00Z',
            durationCode: '3M',
            answers: { project: 'Billing revamp' },
            trainingAck: false,
            dirReasonCode: 'CODE_NOT_ALLOWED',
            dirReason: 'Not allowed.',
            escalation: null,
            failureReason: null,
          },
        }),
        { createRequest },
      ),
    );
    expect(screen.getByLabelText(/^Project/)).toHaveValue('Billing revamp');
    expect(select('License duration')).toHaveTextContent('3 months');
    fireEvent.click(
      screen.getByRole('button', { name: 'Check my eligibility' }),
    );
    await screen.findByText('Validated.');
    expect(createRequest).toHaveBeenCalledWith({
      trainingAck: false,
      duration: '3M',
      answers: { project: 'Billing revamp' },
    });
  });

  // Review of #137: a refusal is not announced in the colour of a success.
  it.each([
    ['RENEWED', 'success'],
    ['DIRECTORY_KO', 'warning'],
    ['DIRECTORY_UNAVAILABLE', 'warning'],
    ['QUEUED', 'info'],
    ['FAILED', 'danger'],
  ] as const)('shows the answer %s as %s', async (outcome, colour) => {
    const renew = jest.fn(async () => ({
      requestId: 5,
      outcome,
      message: 'The answer of the server.',
    }));
    await render(
      api(
        status({
          state: 'ACTIVE',
          activeLicense: { ...LICENSE, renewable: true },
        }),
        { renew },
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Renew' }));
    const notice = await screen.findByText('The answer of the server.');
    expect(notice.closest('[role="status"]')).toHaveAttribute(
      'data-status',
      colour,
    );
  });
});

describe('MyLicensePage with an expired session', () => {
  it('says to sign in again, as the administration does', async () => {
    await render(api(new GcaApiError('HTTP_401', 'Missing credentials', 401)));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Your session has expired: sign in again, then retry (HTTP_401).',
    );
    expect(document.body).not.toHaveTextContent('Missing credentials');
  });
});

describe('MyLicensePage, a request that needs an administrator', () => {
  it.each(['WAITING_LIST', 'BUFFERED'] as const)(
    'says so, without why (%s)',
    async state => {
      await render(api(status({ state, held: true })));
      expect(
        screen.getByText('Your request needs an administrator.'),
      ).toBeInTheDocument();
      expect(document.body).not.toHaveTextContent('directory');
      expect(document.body).not.toHaveTextContent('as soon as a seat is free');
      expect(document.body).not.toHaveTextContent('10 minutes');
    },
  );
});

describe('MyLicensePage, a license that ended while its renewal waited', () => {
  it('says that a place is kept and that an administrator has to agree', async () => {
    await render(
      api(
        status({
          state: 'PENDING_ADMIN',
          licenseEndedAt: '2030-03-01T08:00:00.000Z',
        }),
      ),
    );
    expect(document.body).toHaveTextContent(
      'Your license ended on 2030-03-01, before an administrator answered your renewal.',
    );
    expect(document.body).toHaveTextContent(
      'a place in the waiting list as of that day',
    );
  });
});
