/**
 * The 9-step progress tracker (spec §4.2) and the center-frame state (spec §4.3), computed by the backend so that the
 * frontend holds no rule.
 *
 * Behavioural oracle (ADR 0003): internal/service/home.go:74-355 and internal/domain/domain.go:187-260 at 1cb8855.
 * Departure: the oracle's eighth state FAILED is shown as *New Request* (with the failure) so that the UI has the
 * seven states of spec §4.3.
 */
import type { RequestStatus } from './domain';

export const STEP_IDS = [
  'identity',
  'training',
  'duration',
  'details',
  'directory',
  'admin',
  'credentials',
  'license',
  'email',
] as const;
export type StepId = (typeof STEP_IDS)[number];

/** todo/skipped = grey, active = blue, ok = green, warn = orange, ko = red (spec §4.2). */
export type StepState = 'todo' | 'active' | 'ok' | 'warn' | 'ko' | 'skipped';

export interface Step {
  id: StepId;
  label: string;
  state: StepState;
  hint?: string;
}

// spec §4.2, table "Step / Label"
const LABELS: Record<StepId, string> = {
  identity: 'Identity',
  training: 'Training / policy attestation',
  duration: 'License duration',
  details: 'Usage details',
  directory: 'Directory & eligibility check',
  admin: 'Admin validation',
  credentials: 'Project access',
  license: 'License assignment',
  email: 'Confirmation notification',
};

/** What the tracker needs from a request. */
export interface StepRequest {
  origin: string;
  status: RequestStatus;
  dirOutcome: string | null;
  dirReason: string | null;
  escalated: boolean;
  decision: string | null;
  credentialsDone: boolean;
  licenseDone: boolean;
  emailDone: boolean;
  failureReason: string | null;
}

function set(steps: Step[], id: StepId, state: StepState, hint?: string) {
  const s = steps.find(x => x.id === id)!;
  s.state = state;
  if (hint) s.hint = hint;
  else delete s.hint;
}

/** A fresh tracker: identity active, admin validation grey (oracle: internal/domain/domain.go:240-250). */
export function newSteps(opts: { trainingRequired: boolean }): Step[] {
  const steps: Step[] = STEP_IDS.map(id => ({
    id,
    label: LABELS[id],
    state: 'todo',
  }));
  set(steps, 'admin', 'skipped');
  if (!opts.trainingRequired) set(steps, 'training', 'skipped');
  set(steps, 'identity', 'active');
  return steps;
}

/** The tracker of a request (oracle: internal/service/home.go:276-355). */
export function stepsFor(
  r: StepRequest,
  buffer: { stage: string } | null,
  opts: { trainingRequired: boolean },
): Step[] {
  const st = newSteps(opts);
  const ok = (id: StepId) => set(st, id, 'ok');
  ok('identity');
  if (r.origin === 'FORM') {
    if (opts.trainingRequired) ok('training');
    ok('details');
  } else {
    set(st, 'training', 'skipped');
    set(st, 'details', 'skipped');
  }
  ok('duration');
  if (r.origin !== 'FORM' && r.dirOutcome === null)
    set(st, 'directory', 'skipped');
  else if (r.dirOutcome === null) set(st, 'directory', 'active');
  else if (r.dirOutcome === 'OK') ok('directory');
  else if (r.dirOutcome === 'FUNCTIONAL_KO')
    set(st, 'directory', 'ko', r.dirReason ?? undefined);
  else
    set(
      st,
      'directory',
      'warn',
      'Directory unavailable: try again in a few minutes',
    );

  if (r.escalated) {
    if (r.decision === null)
      set(st, 'admin', 'active', 'Waiting for an administrator');
    else if (r.decision === 'APPROVED') ok('admin');
    else set(st, 'admin', 'ko', 'Rejected');
  } else if (r.origin === 'ADMIN') {
    set(st, 'admin', 'ok', 'Assigned by an administrator');
  }
  if (r.credentialsDone) ok('credentials');
  if (r.licenseDone) ok('license');
  if (r.emailDone) ok('email');
  if (r.status === 'QUEUED') set(st, 'license', 'active', 'Waiting list');
  if (r.status === 'ASSIGNED' && !r.emailDone)
    set(st, 'email', 'warn', 'The notification will be retried');
  if (buffer) {
    const hint = 'Google did not answer in time: automatic retry scheduled';
    if (buffer.stage === 'CREDENTIALS') set(st, 'credentials', 'warn', hint);
    if (buffer.stage === 'LICENSE') set(st, 'license', 'warn', hint);
  }
  if (r.status === 'FAILED') {
    const stage = (r.failureReason ?? '').split(':')[0];
    set(
      st,
      stage === 'CREDENTIALS' ? 'credentials' : 'license',
      'ko',
      'Technical failure',
    );
  }
  return st;
}

/** The tracker of an active license: all green, admin validation green only when escalated (home.go:232-253). */
export function allDoneSteps(r: StepRequest | null): Step[] {
  const st: Step[] = STEP_IDS.map(id => ({
    id,
    label: LABELS[id],
    state: 'ok',
  }));
  set(st, 'admin', 'skipped');
  if (r?.escalated) set(st, 'admin', 'ok');
  if (r && r.origin !== 'FORM') {
    set(st, 'training', 'skipped');
    set(st, 'details', 'skipped');
    set(st, 'directory', 'skipped');
    if (r.origin === 'ADMIN')
      set(st, 'admin', 'ok', 'Assigned by an administrator');
  }
  if (r && r.status === 'ASSIGNED' && !r.emailDone)
    set(st, 'email', 'warn', 'The notification will be retried');
  return st;
}

/** The seven center-frame states of spec §4.3. */
export const USER_STATES = [
  'ACTIVE',
  'BUFFERED',
  'PENDING_ADMIN',
  'REJECTED',
  'WAITING_LIST',
  'DIRECTORY_KO',
  'NEW_REQUEST',
] as const;
export type UserState = (typeof USER_STATES)[number];

/**
 * Priority: an active license, then the buffer, then the open request, then the latest closed request (a rejection
 * stays visible until a new request starts). Oracle: internal/service/home.go:74-211.
 */
export function userState(input: {
  licensed: boolean;
  buffered: boolean;
  open?: RequestStatus;
  latest?: RequestStatus;
}): UserState {
  if (input.licensed) return 'ACTIVE';
  if (input.buffered || input.open === 'BUFFERED') return 'BUFFERED';
  switch (input.open) {
    case 'PENDING_ADMIN':
      return 'PENDING_ADMIN';
    case 'QUEUED':
      return 'WAITING_LIST';
    case 'DIRECTORY_KO':
      return 'DIRECTORY_KO';
    default:
  }
  if (!input.open && input.latest === 'REJECTED') return 'REJECTED';
  return 'NEW_REQUEST';
}
