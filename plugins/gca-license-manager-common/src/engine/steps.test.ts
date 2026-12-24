import { allDoneSteps, newSteps, stepsFor, STEP_IDS, userState } from './steps';

const byId = (steps: ReturnType<typeof newSteps>) =>
  Object.fromEntries(steps.map(s => [s.id, s.state]));

const base = {
  origin: 'FORM',
  status: 'DRAFT' as const,
  dirOutcome: null,
  dirReason: null,
  escalated: false,
  decision: null,
  credentialsDone: false,
  licenseDone: false,
  emailDone: false,
  failureReason: null,
};

// Behavioural oracle (ADR 0003): internal/service/home.go:232-355 and internal/domain/domain.go:187-260 at 1cb8855.
describe('steps engine (spec §4.2)', () => {
  it('lists the nine steps in order, admin validation grey', () => {
    const steps = newSteps({ trainingRequired: true });
    expect(steps.map(s => s.id)).toEqual(STEP_IDS);
    expect(steps).toHaveLength(9);
    expect(byId(steps).admin).toBe('skipped');
    expect(byId(steps).identity).toBe('active');
  });

  it('greys the training step when no attestation is required', () => {
    expect(byId(newSteps({ trainingRequired: false })).training).toBe(
      'skipped',
    );
  });

  it('shows a functional KO in red with its reason', () => {
    const steps = stepsFor(
      {
        ...base,
        status: 'DIRECTORY_KO',
        dirOutcome: 'FUNCTIONAL_KO',
        dirReason: 'External',
      },
      null,
      { trainingRequired: true },
    );
    const dir = steps.find(s => s.id === 'directory');
    expect(dir).toMatchObject({ state: 'ko', hint: 'External' });
  });

  it('shows a technical KO in orange', () => {
    const steps = stepsFor({ ...base, dirOutcome: 'TECHNICAL_KO' }, null, {
      trainingRequired: true,
    });
    expect(byId(steps).directory).toBe('warn');
  });

  it('shows an escalation waiting in blue, then approved or rejected', () => {
    const pending = {
      ...base,
      status: 'PENDING_ADMIN' as const,
      dirOutcome: 'FUNCTIONAL_KO',
      escalated: true,
    };
    expect(
      byId(stepsFor(pending, null, { trainingRequired: true })).admin,
    ).toBe('active');
    expect(
      byId(
        stepsFor({ ...pending, decision: 'APPROVED' }, null, {
          trainingRequired: true,
        }),
      ).admin,
    ).toBe('ok');
    expect(
      byId(
        stepsFor(
          { ...pending, status: 'REJECTED', decision: 'REJECTED' },
          null,
          { trainingRequired: true },
        ),
      ).admin,
    ).toBe('ko');
  });

  it('marks the buffered stage orange and the waiting list blue', () => {
    const buffered = stepsFor(
      { ...base, status: 'BUFFERED', dirOutcome: 'OK', credentialsDone: true },
      { stage: 'LICENSE' },
      { trainingRequired: true },
    );
    expect(byId(buffered)).toMatchObject({
      credentials: 'ok',
      license: 'warn',
    });
    const queued = stepsFor(
      { ...base, status: 'QUEUED', dirOutcome: 'OK' },
      null,
      { trainingRequired: true },
    );
    expect(byId(queued).license).toBe('active');
  });

  it('shows a failure at the stage named by the failure reason', () => {
    const failed = stepsFor(
      {
        ...base,
        status: 'FAILED',
        dirOutcome: 'OK',
        failureReason: 'CREDENTIALS: 403',
      },
      null,
      { trainingRequired: true },
    );
    expect(byId(failed).credentials).toBe('ko');
  });

  it('all green for an active license, the e-mail orange until sent', () => {
    const steps = allDoneSteps({
      ...base,
      status: 'ASSIGNED',
      emailDone: false,
    });
    expect(byId(steps)).toMatchObject({
      license: 'ok',
      admin: 'skipped',
      email: 'warn',
    });
    expect(byId(allDoneSteps(null)).email).toBe('ok');
  });
});

describe('userState (spec §4.3)', () => {
  it('resolves the seven center-frame states in priority order', () => {
    expect(userState({ licensed: true, buffered: true, open: 'QUEUED' })).toBe(
      'ACTIVE',
    );
    expect(
      userState({ licensed: false, buffered: true, open: 'BUFFERED' }),
    ).toBe('BUFFERED');
    expect(
      userState({ licensed: false, buffered: false, open: 'PENDING_ADMIN' }),
    ).toBe('PENDING_ADMIN');
    expect(
      userState({ licensed: false, buffered: false, open: 'QUEUED' }),
    ).toBe('WAITING_LIST');
    expect(
      userState({ licensed: false, buffered: false, open: 'DIRECTORY_KO' }),
    ).toBe('DIRECTORY_KO');
    expect(
      userState({ licensed: false, buffered: false, latest: 'REJECTED' }),
    ).toBe('REJECTED');
    expect(
      userState({
        licensed: false,
        buffered: false,
        open: 'DRAFT',
        latest: 'REJECTED',
      }),
    ).toBe('NEW_REQUEST');
    expect(
      userState({ licensed: false, buffered: false, latest: 'FAILED' }),
    ).toBe('NEW_REQUEST');
  });
});

it('names the access step in the words of the page', () => {
  expect(
    newSteps({ trainingRequired: false }).find(s => s.id === 'credentials')
      ?.label,
  ).toBe('Project access');
});
