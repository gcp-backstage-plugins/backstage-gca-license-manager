/**
 * *My License* (spec §4.1-4.3, issue #18): the header with the pool counters and the shadow mode badge, the 9-step
 * progress tracker and the center frame of the seven user states. Everything renders from `GET /v1/me/status`: the
 * backend computes the steps and the state, the page holds no rule. A backend error shows its code and a retry.
 */
import { useApi } from '@backstage/core-plugin-api';
import {
  ESCALATION_REASON_MAX,
  ESCALATION_REASON_MIN,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import type {
  EndReason,
  FormQuestion,
  MeStatus,
  RequestResult,
  Step,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import {
  RagStatus,
  ShadowModeBadge,
  StatusChip,
} from '@gcp-backstage/backstage-plugin-gcp-core-react';
import { ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import {
  GcaApiError,
  GcaLicenseManagerApi,
  gcaLicenseManagerApiRef,
} from '../api';

const DAY_MS = 24 * 60 * 60 * 1000;

const STEP_STATES: Record<Step['state'], [RagStatus, string]> = {
  todo: ['grey', 'To do'],
  active: ['grey', 'In progress'],
  ok: ['green', 'Done'],
  warn: ['amber', 'Retrying'],
  ko: ['red', 'Blocked'],
  skipped: ['grey', 'Skipped'],
};

const CREDENTIALS: Record<string, [RagStatus, string]> = {
  OK: ['green', 'Present'],
  MISSING: ['red', 'Missing'],
  UNKNOWN: ['grey', 'Unknown'],
};

const STAGES: Record<string, string> = {
  CREDENTIALS: 'Target credentials',
  LICENSE: 'License assignment',
  NOTIFICATION: 'Confirmation notification',
};

// spec §4.3, "Previous Licenses".
const END_REASONS: Record<EndReason, string> = {
  UNUSED: 'Unused',
  EXPIRED: 'Expired',
  ADMIN_REMOVAL: 'Admin removal',
  EXTERNAL_REMOVAL: 'Removed outside portal',
  SUBSCRIPTION_ENDED: 'Subscription ended',
  USER_RELEASE: 'Released by you',
};

const LINK_LABELS: Record<string, string> = {
  userGuide: 'User guide',
  adminGuide: 'Admin guide',
  training: 'Training',
  ideSetupGuide: 'IDE setup guide',
  usagePolicy: 'Usage policy',
  help: 'Help',
  support: 'Support',
};

const day = (iso: string | null | undefined) => (iso ? iso.slice(0, 10) : '');
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

function errorText(e: unknown): { code: string; message: string } {
  if (e instanceof GcaApiError) return { code: e.code, message: e.message };
  return {
    code: 'UNKNOWN',
    message: e instanceof Error ? e.message : String(e),
  };
}

/** The configured links among `keys`; an empty one is hidden. */
function Links(props: { links: Record<string, string>; keys: string[] }) {
  const shown = props.keys.filter(k => props.links[k]);
  if (shown.length === 0) return null;
  return (
    <ul>
      {shown.map(k => (
        <li key={k}>
          <a href={props.links[k]} target="_blank" rel="noopener noreferrer">
            {LINK_LABELS[k] ?? k}
          </a>
        </li>
      ))}
    </ul>
  );
}

function Facts(props: { rows: Array<[string, ReactNode]> }) {
  return (
    <dl>
      {props.rows.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function StepTracker(props: { steps: Step[] }) {
  return (
    <ol aria-label="Request progress">
      {props.steps.map(s => {
        const [rag, label] = STEP_STATES[s.state];
        return (
          <li
            key={s.id}
            aria-current={s.state === 'active' ? 'step' : undefined}
          >
            <span>{s.label}</span> <StatusChip status={rag} label={label} />
            {s.hint ? <div>{s.hint}</div> : null}
          </li>
        );
      })}
    </ol>
  );
}

type Act = (run: () => Promise<RequestResult>) => void;

function ActiveFrame(props: {
  status: MeStatus;
  now: Date;
  act: Act;
  api: Actions;
}) {
  const { status, now, act, api } = props;
  const l = status.activeLicense!;
  const [duration, setDuration] = useState(l.durationCode);
  const left = Math.ceil((Date.parse(l.expiresAt) - now.getTime()) / DAY_MS);
  const [credRag, credLabel] =
    CREDENTIALS[l.credentials] ?? CREDENTIALS.UNKNOWN;
  return (
    <section aria-labelledby="gca-frame">
      <h2 id="gca-frame">Your license is active</h2>
      <Facts
        rows={[
          ['Start date', day(l.assignedAt)],
          [
            'Planned end date',
            `${day(l.expiresAt)} (${
              left > 0 ? `in ${plural(left, 'day')}` : 'ends today'
            })`,
          ],
          [
            'Last recorded usage',
            l.lastUsageAt ? day(l.lastUsageAt) : 'No usage recorded yet',
          ],
          [
            'Removal if unused',
            l.adminReserved || !l.idleRemovalAt
              ? 'Reserved by an administrator: never removed for inactivity'
              : day(l.idleRemovalAt),
          ],
          [
            'Target credentials',
            <StatusChip status={credRag} label={credLabel} />,
          ],
        ]}
      />
      <Links links={status.links} keys={['ideSetupGuide', 'usagePolicy']} />
      {l.renewable ? (
        <form
          onSubmit={e => {
            e.preventDefault();
            act(() => api.renew({ duration }));
          }}
        >
          <label htmlFor="gca-renew-duration">Renewal duration</label>{' '}
          <select
            id="gca-renew-duration"
            value={duration}
            onChange={e => setDuration(e.target.value)}
          >
            {status.form.durations.map(d => (
              <option key={d.code} value={d.code}>
                {d.label}
              </option>
            ))}
          </select>{' '}
          <button type="submit">Renew</button>
        </form>
      ) : (
        <p>Renewal opens on {day(l.renewalOpensAt)}.</p>
      )}
    </section>
  );
}

/** One configured question of step 4; the backend validates the answers. */
function Question(props: {
  q: FormQuestion;
  value: string;
  onChange: (v: string) => void;
}) {
  const { q, value, onChange } = props;
  const id = `gca-q-${q.id}`;
  const common = {
    id,
    value,
    required: q.required,
    minLength: q.minLength,
    maxLength: q.maxLength,
  };
  let field: ReactNode;
  if (q.type === 'select') {
    field = (
      <select
        id={id}
        value={value}
        required={q.required}
        onChange={e => onChange(e.target.value)}
      >
        <option value="">—</option>
        {(q.options ?? []).map(o => (
          <option key={o} value={o}>
            {o}
          </option>
        ))}
      </select>
    );
  } else if (q.type === 'textarea') {
    field = <textarea {...common} onChange={e => onChange(e.target.value)} />;
  } else {
    field = (
      <input type="text" {...common} onChange={e => onChange(e.target.value)} />
    );
  }
  return (
    <div>
      <label htmlFor={id}>{q.label}</label> {field}
    </div>
  );
}

/** Steps 1-5 of spec §4.2: identity, training, duration, usage details, then the directory check. */
function RequestWizard(props: {
  status: MeStatus;
  act: Act;
  api: Actions;
  /** The previous request, whose duration and answers pre-fill the form (Rejected state). */
  from?: { durationCode: string; answers: Record<string, string> };
}) {
  const { status: s, act, api, from } = props;
  const [trainingAck, setTrainingAck] = useState(false);
  const [duration, setDuration] = useState(
    from && s.form.durations.some(d => d.code === from.durationCode)
      ? from.durationCode
      : s.form.defaultDuration,
  );
  const [answers, setAnswers] = useState<Record<string, string>>(
    from?.answers ?? {},
  );
  const blocked = s.form.trainingRequired && !trainingAck;
  return (
    <form
      aria-label="New license request"
      onSubmit={e => {
        e.preventDefault();
        const filled = Object.fromEntries(
          Object.entries(answers).filter(([, v]) => v !== ''),
        );
        act(() =>
          api.createRequest({ trainingAck, duration, answers: filled }),
        );
      }}
    >
      <p>Signed in as {s.email}</p>
      {s.form.trainingRequired ? (
        <fieldset>
          <legend>Training</legend>
          <Links links={s.links} keys={['training']} />
          <input
            id="gca-training"
            type="checkbox"
            checked={trainingAck}
            onChange={e => setTrainingAck(e.target.checked)}
          />{' '}
          <label htmlFor="gca-training">
            I completed the required training
          </label>
        </fieldset>
      ) : null}
      <div>
        <label htmlFor="gca-duration">License duration</label>{' '}
        <select
          id="gca-duration"
          value={duration}
          onChange={e => setDuration(e.target.value)}
        >
          {s.form.durations.map(d => (
            <option key={d.code} value={d.code}>
              {d.label}
            </option>
          ))}
        </select>
      </div>
      {s.form.questions.map(q => (
        <Question
          key={q.id}
          q={q}
          value={answers[q.id] ?? ''}
          onChange={v => setAnswers(a => ({ ...a, [q.id]: v }))}
        />
      ))}
      <button type="submit" disabled={blocked}>
        Check my eligibility
      </button>
    </form>
  );
}

/** The justification form of the Directory KO state (spec §4.3). */
function EscalationForm(props: { requestId: number; act: Act; api: Actions }) {
  const [orgUnit, setOrgUnit] = useState('');
  const [project, setProject] = useState('');
  const [reason, setReason] = useState('');
  return (
    <form
      aria-label="Escalate to an administrator"
      onSubmit={e => {
        e.preventDefault();
        props.act(() =>
          props.api.escalate(props.requestId, { orgUnit, project, reason }),
        );
      }}
    >
      <div>
        <label htmlFor="gca-esc-org">Organizational unit</label>{' '}
        <input
          id="gca-esc-org"
          required
          value={orgUnit}
          onChange={e => setOrgUnit(e.target.value)}
        />
      </div>
      <div>
        <label htmlFor="gca-esc-project">Project</label>{' '}
        <input
          id="gca-esc-project"
          required
          value={project}
          onChange={e => setProject(e.target.value)}
        />
      </div>
      <div>
        <label htmlFor="gca-esc-reason">Justification</label>{' '}
        <textarea
          id="gca-esc-reason"
          required
          minLength={ESCALATION_REASON_MIN}
          maxLength={ESCALATION_REASON_MAX}
          value={reason}
          onChange={e => setReason(e.target.value)}
        />
      </div>
      <button type="submit">Escalate</button>
    </form>
  );
}

function Frame(props: { status: MeStatus; now: Date; act: Act; api: Actions }) {
  const { status: s, act, api } = props;
  switch (s.state) {
    case 'ACTIVE':
      return s.activeLicense ? (
        <ActiveFrame status={s} now={props.now} act={act} api={api} />
      ) : null;
    case 'BUFFERED':
      return (
        <section aria-labelledby="gca-frame">
          <h2 id="gca-frame">Your request is being completed</h2>
          <p>Priority assignment in progress — check back in ~10 minutes.</p>
          {s.buffer ? (
            <Facts
              rows={[
                ['Since', day(s.buffer.createdAt)],
                ['Failing stage', STAGES[s.buffer.stage] ?? s.buffer.stage],
                ['Attempts', String(s.buffer.attempts)],
                [
                  'Priority position',
                  `#${s.buffer.position} of ${s.buffer.total}`,
                ],
              ]}
            />
          ) : null}
        </section>
      );
    case 'PENDING_ADMIN':
      return (
        <section aria-labelledby="gca-frame">
          <h2 id="gca-frame">Waiting for an administrator</h2>
          {s.request ? (
            <Facts
              rows={[
                ['Submitted on', day(s.request.createdAt)],
                ['Duration', s.request.durationCode],
                ['Directory result', s.request.dirReason ?? ''],
                ['Organizational unit', s.request.escalation?.orgUnit ?? ''],
                ['Project', s.request.escalation?.project ?? ''],
                ['Justification', s.request.escalation?.reason ?? ''],
                ...Object.entries(s.request.answers).map(
                  ([k, v]) => [k, v] as [string, ReactNode],
                ),
              ]}
            />
          ) : null}
          <p>
            {plural(s.counts.requests, 'request')},{' '}
            {plural(s.counts.rejections, 'rejection')}
          </p>
        </section>
      );
    case 'REJECTED':
      return (
        <section aria-labelledby="gca-frame">
          <h2 id="gca-frame">Your last request was rejected</h2>
          <table>
            <caption>Past rejections</caption>
            <thead>
              <tr>
                <th scope="col">Date</th>
                <th scope="col">Your justification</th>
                <th scope="col">Administrator</th>
                <th scope="col">Reason</th>
              </tr>
            </thead>
            <tbody>
              {s.rejections.map((r, i) => (
                <tr key={i}>
                  <td>{day(r.decidedAt)}</td>
                  <td>{r.escalationReason}</td>
                  <td>{r.decidedBy}</td>
                  <td>{r.reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <h3>Submit a new request</h3>
          <RequestWizard status={s} act={act} api={api} from={s.request} />
        </section>
      );
    case 'WAITING_LIST':
      return (
        <section aria-labelledby="gca-frame">
          <h2 id="gca-frame">Pool exhausted</h2>
          <p>
            You are on the waiting list: a license is assigned as soon as a seat
            is free.
          </p>
          {s.queue ? (
            <Facts
              rows={[
                ['Requested on', day(s.queue.requestedAt)],
                ['On the list since', day(s.queue.enqueuedAt)],
                ['Position', `#${s.queue.position} of ${s.queue.total}`],
              ]}
            />
          ) : null}
          <button type="button" onClick={() => act(() => api.leaveQueue())}>
            Leave the waiting list
          </button>
        </section>
      );
    case 'DIRECTORY_KO':
      return (
        <section aria-labelledby="gca-frame">
          <h2 id="gca-frame">Your request cannot be approved automatically</h2>
          {s.request ? (
            <>
              <p>{s.request.dirReason}</p>
              <p>
                Reason code: <code>{s.request.dirReasonCode}</code>
              </p>
              {s.request.canEscalate === false ? (
                <>
                  <p>
                    This request cannot be sent to an administrator. Have your
                    directory record corrected, then check your eligibility
                    again.
                  </p>
                  <RequestWizard
                    status={s}
                    act={act}
                    api={api}
                    from={s.request}
                  />
                </>
              ) : (
                <EscalationForm requestId={s.request.id} act={act} api={api} />
              )}
              <button
                type="button"
                onClick={() => act(() => api.withdraw(s.request!.id))}
              >
                Withdraw
              </button>
            </>
          ) : null}
        </section>
      );
    default:
      return (
        <section aria-labelledby="gca-frame">
          <h2 id="gca-frame">Request a license</h2>
          {s.pool?.exhausted ? (
            <p role="note">
              Pool exhausted — your request will join the waiting list at
              position #{s.pool.nextPosition}.
            </p>
          ) : null}
          {s.lastFailure ? <p>{s.lastFailure}</p> : null}
          <DraftOrWizard status={s} now={props.now} act={act} api={api} />
        </section>
      );
  }
}

type Actions = Omit<GcaLicenseManagerApi, 'getStatus'>;

/** New request: Submit for a draft validated and still valid, else the check again from the draft, else the wizard. */
function DraftOrWizard(props: {
  status: MeStatus;
  now: Date;
  act: Act;
  api: Actions;
}) {
  const { status: s, act, api } = props;
  const draft = s.request?.status === 'DRAFT' ? s.request : undefined;
  if (!draft) return <RequestWizard status={s} act={act} api={api} />;
  const withdraw = (
    <button type="button" onClick={() => act(() => api.withdraw(draft.id))}>
      Withdraw
    </button>
  );
  if (isValidated(draft, props.now))
    return (
      <>
        <p>The directory validated your request: you can submit it.</p>
        <button type="button" onClick={() => act(() => api.submit(draft.id))}>
          Submit my request
        </button>{' '}
        {withdraw}
      </>
    );
  // Review LOT-002 finding 2: not validated (directory unavailable) or too old: check again from the draft.
  return (
    <>
      <p>
        {draft.dirOutcome === 'OK'
          ? 'The directory validation has expired: please check your eligibility again.'
          : draft.dirReason ?? 'Your eligibility has not been checked yet.'}
      </p>
      <RequestWizard status={s} act={act} api={api} from={draft} />
      {withdraw}
    </>
  );
}

/** A draft can be submitted only while the directory validation the backend reports is still valid. */
function isValidated(r: NonNullable<MeStatus['request']>, now: Date): boolean {
  return (
    r.dirOutcome === 'OK' &&
    !!r.dirValidUntil &&
    new Date(r.dirValidUntil).getTime() > now.getTime()
  );
}

/** @public */
export function MyLicensePage(props: { now?: () => Date }) {
  const api = useApi(gcaLicenseManagerApiRef);
  const now = props.now ?? (() => new Date());
  const [status, setStatus] = useState<MeStatus>();
  const [loadError, setLoadError] = useState<{
    code: string;
    message: string;
  }>();
  const [notice, setNotice] = useState<string>();
  const [actionError, setActionError] = useState<{
    code: string;
    message: string;
  }>();
  const [busy, setBusy] = useState(false);
  // The result of an action takes the focus, so a screen reader reads it and the keyboard starts from it (#18).
  const result = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (!busy) result.current?.focus();
  }, [busy, notice, actionError]);

  const load = useCallback(async () => {
    setLoadError(undefined);
    try {
      setStatus(await api.getStatus());
    } catch (e) {
      setLoadError(errorText(e));
    }
  }, [api]);

  useEffect(() => {
    load();
  }, [load]);

  const act: Act = run => {
    if (busy) return;
    setBusy(true);
    setNotice(undefined);
    setActionError(undefined);
    run()
      .then(r => setNotice(r.message))
      .catch(e => setActionError(errorText(e)))
      .then(load)
      .finally(() => setBusy(false));
  };

  let body: ReactNode;
  if (loadError) {
    body = (
      <div role="alert">
        <p>
          Your license status could not be loaded ({loadError.code}):{' '}
          {loadError.message}
        </p>
        <button type="button" onClick={() => load()}>
          Retry
        </button>
      </div>
    );
  } else if (!status) {
    body = <p aria-busy="true">Loading your license status…</p>;
  } else {
    body = (
      <div aria-busy={busy}>
        {notice ? (
          <p role="status" tabIndex={-1} ref={result}>
            {notice}
          </p>
        ) : null}
        {actionError ? (
          <p role="alert" tabIndex={-1} ref={result}>
            The action failed ({actionError.code}): {actionError.message}
          </p>
        ) : null}
        <StepTracker steps={status.steps} />
        {/* Every control is disabled while an action runs: no second click, no other action meanwhile (#18). */}
        <fieldset
          disabled={busy}
          style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}
        >
          <Frame status={status} now={now()} act={act} api={api} />
        </fieldset>
        {!status.activeLicense && status.previousLicenses.length > 0 ? (
          <table>
            <caption>Previous licenses</caption>
            <thead>
              <tr>
                <th scope="col">Start</th>
                <th scope="col">End</th>
                <th scope="col">Duration</th>
                <th scope="col">End reason</th>
              </tr>
            </thead>
            <tbody>
              {status.previousLicenses.map((p, i) => (
                <tr key={i}>
                  <td>{day(p.assignedAt)}</td>
                  <td>{day(p.endedAt)}</td>
                  <td>{p.durationCode}</td>
                  <td>{END_REASONS[p.endReason] ?? p.endReason}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
        <Links links={status.links} keys={['userGuide', 'help', 'support']} />
      </div>
    );
  }

  return (
    <main>
      <header>
        <h1>My license</h1>
        {status ? (
          <>
            <span>
              {status.pool
                ? `${status.pool.assigned} / ${status.pool.total} seats assigned`
                : 'Seat counters unavailable'}
            </span>{' '}
            <ShadowModeBadge shadowMode={status.shadowMode} />
          </>
        ) : null}
      </header>
      {body}
    </main>
  );
}
