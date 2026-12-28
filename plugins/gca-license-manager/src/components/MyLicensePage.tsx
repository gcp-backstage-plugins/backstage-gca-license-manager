/**
 * *My License* (spec §4.1-4.3, issue #18): the header with the pool counters and the shadow mode badge, the 9-step
 * progress tracker and the center frame of the seven user states. Everything renders from `GET /v1/me/status`: the
 * backend computes the steps and the state, the page holds no rule. A backend error shows its code and a retry.
 */
import { LoadError } from './LoadError';
import { useApi } from '@backstage/core-plugin-api';
import {
  Alert,
  Box,
  Button,
  Card,
  CardBody,
  Cell,
  Checkbox,
  Column,
  Container,
  Flex,
  Grid,
  Link,
  Row,
  TableBody,
  TableHeader,
  TableRoot,
  Text,
  TextAreaField,
  TextField,
} from '@backstage/ui';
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
import {
  ComponentProps,
  createContext,
  ReactNode,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import { GcaLicenseManagerApi, gcaLicenseManagerApiRef } from '../api';
import { ChoiceField } from './ChoiceField';
import {
  changedNothing,
  day,
  errorText,
  ErrorText,
  plural,
  readAgain,
  ReadState,
  READABLE_ERRORS,
} from './format';

const DAY_MS = 24 * 60 * 60 * 1000;

const STEP_STATES: Record<Step['state'], [RagStatus, string]> = {
  todo: ['grey', 'To do'],
  active: ['grey', 'In progress'],
  ok: ['green', 'Done'],
  warn: ['amber', 'Retrying'],
  ko: ['red', 'Blocked'],
  skipped: ['grey', 'Skipped'],
};

/** The access to the projects of a license holder: its state, then what the person can do. */
const ACCESS: Record<string, [RagStatus, string, string]> = {
  OK: [
    'green',
    'Present',
    'Your account has the access the license needs. There is nothing to do.',
  ],
  MISSING: [
    'red',
    'Missing',
    'Your account does not have all the access the license needs. Contact support to have it granted.',
  ],
  UNKNOWN: [
    'grey',
    'Unknown',
    'The access could not be checked. If Gemini Code Assist works in your IDE, there is nothing to do; otherwise try again later, then contact support.',
  ],
};

const ACCESS_UNMANAGED: [RagStatus, string, string] = [
  'grey',
  'Not checked',
  'This portal does not manage the project access. If Gemini Code Assist does not work in your IDE, contact support.',
];

const NEEDS_ADMINISTRATOR = 'Your request needs an administrator.';

const STAGES: Record<string, string> = {
  CREDENTIALS: 'Project access',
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

/** The label of a duration; one no longer offered keeps its code. */
const durationLabel = (s: MeStatus, code: string) =>
  s.form.durations.find(d => d.code === code)?.label ?? code;

/** The label of a question; one no longer configured keeps its id. */
const questionLabel = (s: MeStatus, id: string) =>
  s.form.questions.find(q => q.id === id)?.label ?? id;

/** The configured links among `keys`; an empty one is hidden. */
function Links(props: { links: Record<string, string>; keys: string[] }) {
  const shown = props.keys.filter(k => props.links[k]);
  if (shown.length === 0) return null;
  return (
    <Flex gap="4" style={{ flexWrap: 'wrap' }}>
      {shown.map(k => (
        <Link
          key={k}
          href={props.links[k]}
          target="_blank"
          rel="noopener noreferrer"
        >
          {LINK_LABELS[k] ?? k}
        </Link>
      ))}
    </Flex>
  );
}

function Facts(props: { rows: Array<[string, ReactNode]> }) {
  return (
    <Box as="dl" m="0">
      {/* Label over value on a narrow screen, side by side on a wider one. */}
      {props.rows.map(([label, value]) => (
        <Flex
          key={label}
          direction={{ initial: 'column', sm: 'row' }}
          gap={{ initial: '0.5', sm: '3' }}
          py="1"
        >
          <dt style={{ minWidth: '12rem' }}>
            <Text color="secondary">{label}</Text>
          </dt>
          <dd style={{ margin: 0, overflowWrap: 'anywhere' }}>
            <Text as="div">{value}</Text>
          </dd>
        </Flex>
      ))}
    </Box>
  );
}

function StepTracker(props: { steps: Step[] }) {
  return (
    <Box as="ol" aria-label="Request progress" m="0" p="0">
      {props.steps.map(s => {
        const [rag, label] = STEP_STATES[s.state];
        return (
          <Box
            as="li"
            key={s.id}
            py="2"
            aria-current={s.state === 'active' ? 'step' : undefined}
            style={{ listStyle: 'none' }}
          >
            <Flex align="center" justify="between" gap="3">
              <Text weight={s.state === 'active' ? 'bold' : 'regular'}>
                {s.label}
              </Text>{' '}
              <StatusChip status={rag} label={label} />
            </Flex>
            {s.hint ? (
              <Text as="p" variant="body-small" color="secondary">
                {s.hint}
              </Text>
            ) : null}
          </Box>
        );
      })}
    </Box>
  );
}

/** An action is running: every button waits for it. */
const Busy = createContext(false);

function ActionButton(props: ComponentProps<typeof Button>) {
  const busy = useContext(Busy);
  return <Button {...props} isDisabled={busy || props.isDisabled} />;
}

/** The frame of the state the user is in, under its title. */
function FrameSection(props: { title: string; children: ReactNode }) {
  return (
    <section aria-labelledby="gca-frame">
      <Card>
        <CardBody>
          <Flex direction="column" align="start" gap="3">
            <Text as="h2" id="gca-frame" variant="title-x-small" weight="bold">
              {props.title}
            </Text>
            {props.children}
          </Flex>
        </CardBody>
      </Card>
    </section>
  );
}

/** Fields one under the other, never wider than they can be read. */
const FIELDS = { width: '100%', maxWidth: 480 } as const;

type Act = (run: () => Promise<RequestResult>) => void;

/** The colour of the answer to an action; `success` for the outcomes not listed. */
const NOTICE_STATUS: Partial<
  Record<RequestResult['outcome'], 'info' | 'warning' | 'danger'>
> = {
  QUEUED: 'info',
  BUFFERED: 'info',
  DIRECTORY_KO: 'warning',
  DIRECTORY_UNAVAILABLE: 'warning',
  FAILED: 'danger',
};

type RenewalRequest = NonNullable<
  NonNullable<MeStatus['activeLicense']>['renewalRequest']
>;

const RENEWAL_TITLES: Record<RenewalRequest['outcome'], string> = {
  REFUSED: 'Your renewal was not accepted automatically',
  PENDING_ADMIN: 'Your renewal is waiting for an administrator',
  APPROVED: 'Your renewal was approved',
  REJECTED: 'An administrator rejected your renewal',
  EXPIRED: 'No administrator decided on your renewal in time',
};

/** What became of the last renewal that was not accepted at once; the license itself is shown above it. */
function Renewal(props: {
  r: RenewalRequest;
  expiresAt: string;
  act: Act;
  api: Actions;
}) {
  const { r, act, api } = props;
  if (r.outcome === 'APPROVED')
    return (
      <Text as="p">
        {`Your renewal was approved${
          r.decidedBy ? ` by ${r.decidedBy}` : ''
        }: your license now ends on ${day(props.expiresAt)}.`}
      </Text>
    );
  return (
    <>
      <Text as="h3" variant="body-large" weight="bold">
        {RENEWAL_TITLES[r.outcome]}
      </Text>
      <Text as="p">
        {`Your license is unchanged: it ends on ${day(props.expiresAt)}.`}
      </Text>
      {r.outcome === 'REFUSED' ? (
        <>
          <Text as="p">{r.dirReason}</Text>
          {r.dirReasonCode ? (
            <Text as="p" variant="body-small" color="secondary">
              {`For support: ${r.dirReasonCode}`}
            </Text>
          ) : null}
          {r.canEscalate === false ? (
            <Text as="p">
              {r.escalationBlocked === 'new-check'
                ? 'Renew again: the last check cannot be used anymore.'
                : 'This renewal cannot be sent to an administrator. Have your directory record corrected, then renew again.'}
            </Text>
          ) : (
            <EscalationForm requestId={r.id} act={act} api={api} />
          )}
          <ActionButton
            variant="secondary"
            onPress={() => act(() => api.withdraw(r.id))}
          >
            Withdraw the renewal request
          </ActionButton>
        </>
      ) : null}
      {r.outcome === 'PENDING_ADMIN' ? (
        <Facts
          rows={[
            ['Asked on', day(r.createdAt)],
            ['Justification', r.escalation?.reason ?? ''],
          ]}
        />
      ) : null}
      {r.outcome === 'REJECTED' ? (
        <Text as="p">{`${r.decidedBy}: ${r.decisionReason ?? ''}`}</Text>
      ) : null}
    </>
  );
}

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
  const [accessRag, accessLabel, accessText] =
    l.credentialsManaged === false
      ? ACCESS_UNMANAGED
      : ACCESS[l.credentials] ?? ACCESS.UNKNOWN;
  const renewForm = l.renewable ? (
    <form
      onSubmit={e => {
        e.preventDefault();
        act(() => api.renew({ duration }));
      }}
    >
      <Flex align="end" gap="3" style={{ flexWrap: 'wrap' }}>
        <ChoiceField
          label="Renewal duration"
          isRequired
          style={{ minWidth: '12rem' }}
          value={duration}
          onChange={setDuration}
          options={status.form.durations.map(d => ({
            id: d.code,
            label: d.label,
          }))}
        />
        <ActionButton type="submit">Renew</ActionButton>
      </Flex>
    </form>
  ) : (
    <Text as="p">Renewal opens on {day(l.renewalOpensAt)}.</Text>
  );
  return (
    <FrameSection title="Your license is active">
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
            'Project access',
            <Flex direction="column" align="start" gap="1">
              <StatusChip status={accessRag} label={accessLabel} />
              <span>{accessText}</span>
            </Flex>,
          ],
        ]}
      />
      <Links links={status.links} keys={['ideSetupGuide', 'usagePolicy']} />
      {l.renewalRequest ? (
        <Renewal
          r={l.renewalRequest}
          expiresAt={l.expiresAt}
          act={act}
          api={api}
        />
      ) : null}
      {l.renewalRequest?.outcome === 'PENDING_ADMIN' ? null : renewForm}
    </FrameSection>
  );
}

/** One configured question of step 4; the backend validates the answers. */
function Question(props: {
  q: FormQuestion;
  value: string;
  onChange: (v: string) => void;
}) {
  const { q, value, onChange } = props;
  const common = {
    label: q.label,
    value,
    onChange,
    isRequired: q.required,
    minLength: q.minLength,
    maxLength: q.maxLength,
    style: FIELDS,
  };
  if (q.type === 'select')
    return (
      <ChoiceField
        label={q.label}
        isRequired={q.required}
        style={FIELDS}
        value={value}
        onChange={onChange}
        options={['', ...(q.options ?? [])].map(o => ({
          id: o,
          label: o || '—',
        }))}
      />
    );
  if (q.type === 'textarea') return <TextAreaField {...common} />;
  return <TextField {...common} />;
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
      // The whole frame: without it the fields shrink to their content, far under their 480 px.
      style={{ width: '100%' }}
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
      <Flex direction="column" align="start" gap="3">
        <Text as="p">Signed in as {s.email}</Text>
        {s.form.trainingRequired ? (
          <fieldset
            style={{
              ...FIELDS,
              minWidth: 0,
              margin: 0,
              padding: 'var(--bui-space-3)',
              border: '1px solid var(--bui-border-1)',
              borderRadius: 'var(--bui-radius-3)',
            }}
          >
            <legend>
              <Text variant="body-small" weight="bold">
                Training
              </Text>
            </legend>
            <Flex direction="column" gap="2">
              <Links links={s.links} keys={['training']} />
              <Checkbox isSelected={trainingAck} onChange={setTrainingAck}>
                I completed the required training
              </Checkbox>
            </Flex>
          </fieldset>
        ) : null}
        <ChoiceField
          label="License duration"
          isRequired
          style={FIELDS}
          value={duration}
          onChange={setDuration}
          options={s.form.durations.map(d => ({ id: d.code, label: d.label }))}
        />
        {s.form.questions.map(q => (
          <Question
            key={q.id}
            q={q}
            value={answers[q.id] ?? ''}
            onChange={v => setAnswers(a => ({ ...a, [q.id]: v }))}
          />
        ))}
        <ActionButton type="submit" isDisabled={blocked}>
          Check my eligibility
        </ActionButton>
      </Flex>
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
      // The whole frame: without it the fields shrink to their content, far under their 480 px.
      style={{ width: '100%' }}
      onSubmit={e => {
        e.preventDefault();
        props.act(() =>
          props.api.escalate(props.requestId, { orgUnit, project, reason }),
        );
      }}
    >
      <Flex direction="column" align="start" gap="3">
        <TextField
          label="Organizational unit"
          isRequired
          style={FIELDS}
          value={orgUnit}
          onChange={setOrgUnit}
        />
        <TextField
          label="Project"
          isRequired
          style={FIELDS}
          value={project}
          onChange={setProject}
        />
        <TextAreaField
          label="Justification"
          isRequired
          minLength={ESCALATION_REASON_MIN}
          maxLength={ESCALATION_REASON_MAX}
          style={FIELDS}
          value={reason}
          onChange={setReason}
        />
        <ActionButton type="submit">Escalate</ActionButton>
      </Flex>
    </form>
  );
}

/** The columns of a history that hold a date: it is never broken across lines. */
const DATE_COLUMNS = new Set(['Date', 'Start', 'End']);

/** A short history under its title; the first column names each row. */
function History(props: {
  title: string;
  columns: string[];
  rows: ReactNode[][];
}) {
  return (
    <Box style={{ width: '100%', overflowX: 'auto' }}>
      <Text as="p" variant="body-large" weight="bold">
        {props.title}
      </Text>
      <TableRoot aria-label={props.title} style={{ tableLayout: 'auto' }}>
        <TableHeader>
          {props.columns.map((c, i) => (
            <Column key={c} id={c} isRowHeader={i === 0}>
              {c}
            </Column>
          ))}
        </TableHeader>
        <TableBody>
          {props.rows.map((cells, row) => (
            <Row key={row} id={row}>
              {cells.map((value, i) => (
                <Cell key={props.columns[i]}>
                  <Text
                    style={
                      DATE_COLUMNS.has(props.columns[i])
                        ? { whiteSpace: 'nowrap' }
                        : { overflowWrap: 'break-word' }
                    }
                  >
                    {value}
                  </Text>
                </Cell>
              ))}
            </Row>
          ))}
        </TableBody>
      </TableRoot>
    </Box>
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
        <FrameSection title="Your request is being completed">
          <Text as="p">
            {s.held
              ? NEEDS_ADMINISTRATOR
              : 'Priority assignment in progress — check back in ~10 minutes.'}
          </Text>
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
        </FrameSection>
      );
    case 'PENDING_ADMIN':
      return (
        <FrameSection title="Waiting for an administrator">
          {s.licenseEndedAt ? (
            <Text as="p">
              {`Your license ended on ${day(
                s.licenseEndedAt,
              )}, before an administrator answered your renewal. Your request keeps a place in the waiting list as of that day; an administrator has to agree before a license can be given.`}
            </Text>
          ) : null}
          {s.request ? (
            <Facts
              rows={[
                ['Submitted on', day(s.request.createdAt)],
                ['Duration', durationLabel(s, s.request.durationCode)],
                ['Directory result', s.request.dirReason ?? ''],
                ['Organizational unit', s.request.escalation?.orgUnit ?? ''],
                ['Project', s.request.escalation?.project ?? ''],
                ['Justification', s.request.escalation?.reason ?? ''],
                ...Object.entries(s.request.answers).map(
                  ([k, v]) => [questionLabel(s, k), v] as [string, ReactNode],
                ),
              ]}
            />
          ) : null}
          <Text as="p">
            {`${plural(s.counts.requests, 'request')}, ${plural(
              s.counts.rejections,
              'rejection',
            )}`}
          </Text>
        </FrameSection>
      );
    case 'REJECTED':
      return (
        <FrameSection title="Your last request was rejected">
          <History
            title="Past rejections"
            columns={['Date', 'Your justification', 'Administrator', 'Reason']}
            rows={s.rejections.map(r => [
              day(r.decidedAt),
              r.escalationReason,
              r.decidedBy,
              r.reason,
            ])}
          />
          <Text as="h3" variant="body-large" weight="bold">
            Submit a new request
          </Text>
          <RequestWizard status={s} act={act} api={api} from={s.request} />
        </FrameSection>
      );
    case 'WAITING_LIST':
      return (
        <FrameSection title="Pool exhausted">
          <Text as="p">
            {s.held
              ? NEEDS_ADMINISTRATOR
              : 'You are on the waiting list: a license is assigned as soon as a seat is free.'}
          </Text>
          {s.queue ? (
            <Facts
              rows={[
                ['Requested on', day(s.queue.requestedAt)],
                ['On the list since', day(s.queue.enqueuedAt)],
                ['Position', `#${s.queue.position} of ${s.queue.total}`],
              ]}
            />
          ) : null}
          <ActionButton
            variant="secondary"
            onPress={() => act(() => api.leaveQueue())}
          >
            Leave the waiting list
          </ActionButton>
        </FrameSection>
      );
    case 'DIRECTORY_KO':
      return (
        <FrameSection title="Your request cannot be approved automatically">
          {s.request ? (
            <>
              <Text as="p">{s.request.dirReason}</Text>
              {s.request.dirReasonCode ? (
                <Text as="p" variant="body-small" color="secondary">
                  {`For support: ${s.request.dirReasonCode}`}
                </Text>
              ) : null}
              {s.request.canEscalate === false ? (
                <>
                  <Text as="p">
                    {s.request.escalationBlocked === 'new-check'
                      ? 'Check your eligibility again: the last check cannot be used anymore.'
                      : 'This request cannot be sent to an administrator. Have your directory record corrected, then check your eligibility again.'}
                  </Text>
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
              <ActionButton
                variant="secondary"
                onPress={() => act(() => api.withdraw(s.request!.id))}
              >
                Withdraw
              </ActionButton>
            </>
          ) : null}
        </FrameSection>
      );
    default:
      return (
        <FrameSection title="Request a license">
          {s.pool?.exhausted ? (
            <Alert
              role="note"
              status="warning"
              icon
              title={`Pool exhausted — your request will join the waiting list at position #${s.pool.nextPosition}.`}
            />
          ) : null}
          {s.lastFailure ? <Text as="p">{s.lastFailure}</Text> : null}
          <DraftOrWizard status={s} now={props.now} act={act} api={api} />
        </FrameSection>
      );
  }
}

type Actions = Pick<
  GcaLicenseManagerApi,
  'createRequest' | 'submit' | 'escalate' | 'withdraw' | 'leaveQueue' | 'renew'
>;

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
    <ActionButton
      variant="secondary"
      onPress={() => act(() => api.withdraw(draft.id))}
    >
      Withdraw
    </ActionButton>
  );
  if (isValidated(draft, props.now))
    return (
      <>
        <Text as="p">
          The directory validated your request: you can submit it.
        </Text>
        <Flex gap="2" style={{ flexWrap: 'wrap' }}>
          <ActionButton onPress={() => act(() => api.submit(draft.id))}>
            Submit my request
          </ActionButton>
          {withdraw}
        </Flex>
      </>
    );
  // Review LOT-002 finding 2: not validated (directory unavailable) or too old: check again from the draft.
  return (
    <>
      <Text as="p">
        {draft.dirOutcome === 'OK'
          ? 'The directory validation has expired: please check your eligibility again.'
          : draft.dirReason ?? 'Your eligibility has not been checked yet.'}
      </Text>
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

/** What an action of this page can change: another mark, something was recorded. */
function mark(status?: MeStatus): string {
  return `${status?.state} ${status?.request?.id} ${status?.request?.status}`;
}

/** A CONFLICT after a lost answer; `recorded`: the status, read again, shows a change. */
function actionTitle(
  error: ErrorText,
  unanswered: boolean,
  recorded: boolean,
): string {
  if (unanswered && error.code === 'CONFLICT')
    return recorded
      ? `This is already recorded (CONFLICT): ${error.message}. It may be your first try, whose answer was lost.`
      : `The server answered (CONFLICT): ${error.message}`;
  return changedNothing(error)
    ? `The action failed (${error.code}): ${error.message}`
    : `We do not know whether your action was done (${error.code}).`;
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
  const [notice, setNotice] = useState<RequestResult>();
  const [actionError, setActionError] = useState<ErrorText>();
  // An answer was lost: a CONFLICT after it may be about that very try.
  const unanswered = useRef(false);
  /** The mark of the status when the first unanswered action was sent. */
  const before = useRef('');
  // A read after the first one is running: the state shown before it may not be true anymore.
  const [reading, setReading] = useState(false);
  const [busy, setBusy] = useState(false);
  // The result of an action takes the focus, so a screen reader reads it and the keyboard starts from it (#18).
  const result = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!busy) result.current?.focus();
  }, [busy, notice, actionError]);

  const load = useCallback(async () => {
    setReading(true);
    try {
      setStatus(await api.getStatus());
      setLoadError(undefined);
    } catch (e) {
      setLoadError(errorText(e));
    } finally {
      setReading(false);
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
      // Read again from the moment an outcome is told: the state shown before it may not be true anymore.
      .then(r => {
        unanswered.current = false;
        setReading(true);
        setNotice(r);
      })
      .catch(e => {
        const failure = errorText(e);
        if (!changedNothing(failure) && !unanswered.current) {
          unanswered.current = true;
          before.current = mark(status);
        }
        setReading(true);
        setActionError(failure);
      })
      .then(load)
      .finally(() => setBusy(false));
  };

  let readState: ReadState = 'read';
  if (reading) readState = 'reading';
  else if (loadError) readState = 'failed';
  const conflicted = unanswered.current && actionError?.code === 'CONFLICT';
  const recorded =
    readState === 'read' && !!status && mark(status) !== before.current;
  let advice: string | undefined;
  if (actionError && conflicted && !recorded)
    advice = `Whether your first try was recorded is not known.${
      readState === 'read' ? '' : ` ${readAgain(readState)}`
    }`;
  else if (actionError && (conflicted || !changedNothing(actionError)))
    advice = readAgain(readState);
  const outcome = (
    <>
      {notice ? (
        <Alert
          role="status"
          status={NOTICE_STATUS[notice.outcome] ?? 'success'}
          icon
          tabIndex={-1}
          ref={result}
          title={notice.message}
        />
      ) : null}
      {actionError ? (
        <Alert
          role="alert"
          status="danger"
          icon
          tabIndex={-1}
          ref={result}
          title={actionTitle(actionError, unanswered.current, recorded)}
          description={advice}
        />
      ) : null}
    </>
  );
  // Kept mounted while the status is read again, so that what was typed stays; only hidden.
  // After a failed read, what was read before stays, told as such, with what was typed in it.
  const again = reading && !!status && !loadError;

  let body: ReactNode;
  if (!status) {
    body = loadError ? null : (
      <Text as="p" aria-busy="true">
        Loading your license status…
      </Text>
    );
  } else {
    body = (
      <Flex direction="column" gap="4" aria-busy={busy}>
        {again ? (
          <Text as="p" aria-busy="true">
            Reading your license status again…
          </Text>
        ) : null}
        <Grid.Root
          columns={{ initial: '1', md: '3' }}
          gap="4"
          style={again ? { display: 'none' } : undefined}
        >
          <Grid.Item>
            <Card>
              <CardBody>
                <StepTracker steps={status.steps} />
              </CardBody>
            </Card>
          </Grid.Item>
          <Grid.Item colSpan={{ initial: '1', md: '2' }}>
            {/* Every control is disabled while an action runs: no second click, no other action meanwhile (#18). */}
            <fieldset
              disabled={busy || !!loadError}
              style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}
            >
              <Busy.Provider value={busy}>
                <Frame status={status} now={now()} act={act} api={api} />
              </Busy.Provider>
            </fieldset>
          </Grid.Item>
        </Grid.Root>
        {!again &&
        !status.activeLicense &&
        status.previousLicenses.length > 0 ? (
          <History
            title="Previous licenses"
            columns={['Start', 'End', 'Duration', 'End reason']}
            rows={status.previousLicenses.map(p => [
              day(p.assignedAt),
              day(p.endedAt),
              durationLabel(status, p.durationCode),
              END_REASONS[p.endReason] ?? p.endReason,
            ])}
          />
        ) : null}
        <Links links={status.links} keys={['userGuide', 'help', 'support']} />
      </Flex>
    );
  }

  return (
    <main>
      <Container pt="4" pb="6" style={READABLE_ERRORS}>
        <Flex direction="column" gap="4">
          <Flex
            align="center"
            justify="between"
            gap="3"
            style={{ flexWrap: 'wrap' }}
          >
            <Text as="h1" variant="title-medium" weight="bold">
              My license
            </Text>
            {status && !reading ? (
              <Flex align="center" gap="3" style={{ flexWrap: 'wrap' }}>
                <Text color="secondary">
                  {status.pool
                    ? `${status.pool.assigned} / ${status.pool.total} seats assigned`
                    : 'Seat counters unavailable'}
                </Text>
                <ShadowModeBadge shadowMode={status.shadowMode} />
              </Flex>
            ) : null}
          </Flex>
          {outcome}
          {loadError ? (
            <LoadError
              what="Your license status"
              error={loadError}
              old={!!status}
              retrying={reading}
              onRetry={() => load()}
            />
          ) : null}
          {body}
        </Flex>
      </Container>
    </main>
  );
}
