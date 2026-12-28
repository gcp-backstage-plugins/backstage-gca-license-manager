/**
 * One escalated request (issue #93, spec §5.1): who asks and why, what the directory said, and the two decisions.
 * After a decision or a refusal the request is read again, so that what is shown is what is stored.
 */
import { useApi } from '@backstage/core-plugin-api';
import { Alert, Box, Button, Card, CardBody, Flex, Text } from '@backstage/ui';
import type {
  ApprovalDetail,
  ApprovalResult,
  MeStatus,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import { ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { gcaLicenseManagerApiRef } from '../api';
import {
  ACCOUNT_TYPES,
  directoryOutcome,
  durationLabel,
  Durations,
  expiry,
  extendsLicense,
  isWaiting,
  NOT_PROVIDED,
  or,
  renewalNote,
  renewedUntil,
  STATUSES,
  statusText,
} from './approvalText';
import {
  ApproveDialog,
  RejectDialog,
  rejectionNotice,
} from './DecisionDialogs';
import { Fact, Facts, WRAPPED } from './Facts';
import {
  changedNothing,
  day,
  ErrorText,
  plural,
  readAgain,
  ReadState,
} from './format';
import { LoadError } from './LoadError';
import { useLoad } from './useLoad';

function Part(props: { title: string; children: ReactNode }) {
  return (
    <Card>
      <CardBody>
        <Flex direction="column" gap="3">
          <Text as="h3" variant="body-large" weight="bold">
            {props.title}
          </Text>
          {props.children}
        </Flex>
      </CardBody>
    </Card>
  );
}

function seatsText(pool: MeStatus['pool'] | undefined): string {
  if (!pool) return 'Seat availability is not known here.';
  const counted = `${pool.assigned} of ${pool.total} seats are assigned.`;
  return pool.effectiveAvailable > 0 && pool.nextPosition === 1
    ? `${counted} A seat can be given now.`
    : `${counted} No seat can be given now: approved, this request would be number ${pool.nextPosition} in the waiting list.`;
}

/**
 * The seat counters, from the status of the signed-in user: absent when it cannot be read. `refresh` reads them
 * again.
 */
function useSeats() {
  const api = useApi(gcaLicenseManagerApiRef);
  const [pool, setPool] = useState<MeStatus['pool']>();
  const [asked, setAsked] = useState(0);
  useEffect(() => {
    let open = true;
    setPool(undefined);
    api
      .getStatus()
      .then(s => open && setPool(s.pool))
      .catch(() => {});
    return () => {
      open = false;
    };
  }, [api, asked]);
  const refresh = useCallback(() => setAsked(n => n + 1), []);
  return { seats: seatsText(pool), refresh };
}

export interface Notice {
  kind: 'success' | 'info' | 'danger';
  title: string;
  description?: string;
  /** A refusal interrupts; an outcome is announced politely. */
  refused?: boolean;
}

function outcomeNotice(result: ApprovalResult): Notice {
  if (result.outcome === 'ASSIGNED') {
    const end = renewedUntil(result);
    if (end)
      return {
        kind: 'success',
        title: `Renewal approved: the license now ends on ${day(end)}.`,
      };
    return {
      kind: 'success',
      title: 'License given.',
      description: result.renewal
        ? 'The license it was to renew had ended: this is a new one.'
        : undefined,
    };
  }
  if (result.outcome === 'FAILED')
    return {
      kind: 'danger',
      title: 'Approved, but no license could be given.',
      description: result.message,
    };
  if (result.refusedByGoogle)
    return {
      kind: 'danger',
      title:
        'Approved, but Google refused the license manager: no license yet.',
      description: result.message,
    };
  const position =
    result.queuePosition === undefined
      ? ''
      : ` This request is number ${result.queuePosition} in the waiting list.`;
  return {
    kind: 'info',
    title:
      result.outcome === 'QUEUED'
        ? 'Approved: waiting for a seat.'
        : 'Approved: being processed.',
    description: `${result.message}${position}`,
  };
}

/** What the request, read again, says was done with it, and by whom. */
function recorded(read?: {
  state: ReadState;
  request: ApprovalDetail | undefined;
}): string {
  if (!read) return 'Open the request to see what is recorded.';
  if (read.state !== 'read' || !read.request) return readAgain(read.state);
  const { decision } = read.request;
  if (!decision) return `Recorded: ${statusText(read.request)}.`;
  return `${decision.decision === 'APPROVED' ? 'Approved' : 'Rejected'} by ${
    decision.by
  } on ${day(decision.at)}.`;
}

/**
 * What a refusal says depends on what the request, read again, has become. Without `read`, the request left is not
 * shown anymore.
 */
function refusalNotice(
  refusal: ErrorText,
  read?: { state: ReadState; request: ApprovalDetail | undefined },
  /** An answer was lost for this request before this refusal. */
  unanswered = false,
): Notice {
  const { code, message } = refusal;
  const waiting =
    read?.state === 'read' && !!read.request && isWaiting(read.request);
  if (unanswered && code === 'CONFLICT') {
    // Said only when a read showed it: this one, or the dialog's, which has no server message (`onChanged`).
    if (!message || (read?.state === 'read' && read.request && !waiting))
      return {
        kind: 'info',
        refused: true,
        title: 'This request is already decided.',
        description: `${recorded(
          read,
        )} It may be your own first try, whose answer was lost.`,
      };
    let description = 'Whether your first try was taken is not known.';
    if (waiting) description += ' The request is still waiting.';
    else if (read) description += ` ${readAgain(read.state)}`;
    return {
      kind: 'danger',
      refused: true,
      title: `The server answered (CONFLICT): ${message}`,
      description,
    };
  }
  if (!changedNothing(refusal)) {
    let description = 'Open the request to see what is recorded.';
    if (read)
      description = waiting
        ? 'Read again: it is still waiting for a decision. A slow server may still record yours; deciding again is safe, only one decision is kept.'
        : readAgain(read.state);
    return {
      kind: 'danger',
      refused: true,
      title: `We do not know whether your decision was taken (${code}).`,
      description,
    };
  }
  let description: string | undefined;
  // For a renewal the server's words say what to do: it may be to approve again.
  if (waiting)
    description = read!.request!.renewal
      ? 'The request is still waiting.'
      : 'The request is still waiting: you can reject it, or leave it to expire.';
  return {
    kind: 'danger',
    refused: true,
    title: `Your decision was not taken (${code}): ${message}`,
    description,
  };
}

function RequestFacts(props: {
  request: ApprovalDetail;
  durations: Durations;
  shadowMode: boolean;
  seats: string;
}) {
  const { request: r, durations } = props;
  const d = r.directory;
  const waiting = isWaiting(r);
  const decision: Fact[] = r.decision
    ? [
        [
          'Decision',
          `${r.decision.decision === 'APPROVED' ? 'Approved' : 'Rejected'} by ${
            r.decision.by
          } on ${day(r.decision.at)}`,
        ],
        ['Reason given', or(r.decision.reason)],
      ]
    : [];
  let becameExternal = 'Cannot be told right now';
  if (r.externalSinceRequest !== null)
    becameExternal = r.externalSinceRequest ? 'Yes' : 'No';
  return (
    <>
      <Part title="Request">
        <Facts
          rows={[
            ['Status', statusText(r)],
            ['Duration asked', durationLabel(durations, r.duration)],
            ['Escalated on', or(day(r.escalatedAt))],
            ...(waiting
              ? ([
                  [
                    r.renewal ? 'Request expires on' : 'Expires on',
                    expiry(r, props.shadowMode),
                  ],
                ] as Fact[])
              : []),
            ...decision,
            [
              'Source',
              r.source === 'imported'
                ? 'Imported: without the form of this plugin'
                : 'This portal',
            ],
          ]}
        />
        {waiting && !props.shadowMode && !extendsLicense(r) ? (
          <Text as="p">{props.seats}</Text>
        ) : null}
      </Part>
      <Part title="Why they ask">
        <Facts
          rows={[
            ['Reason', or(r.escalation.reason)],
            ['Organization unit', or(r.escalation.orgUnit)],
            ['Project', or(r.escalation.project)],
            ['Comment', or(r.escalation.comment)],
            ...r.answers.map(a => [a.label, or(a.value)] as Fact),
          ]}
        />
      </Part>
      <Part title="What the directory said">
        <Facts
          rows={[
            ['Result', directoryOutcome(r)],
            ['Rule that matched', or(d.reasonCode)],
            ['What the requester was told', or(d.reason)],
            ['Checked on', or(day(d.checkedAt))],
            ['Account values answered on', or(day(d.answeredAt))],
            ['Account status', or(d.status)],
            [
              'Account type',
              d.accountType ? ACCOUNT_TYPES[d.accountType] : NOT_PROVIDED,
            ],
            ...(waiting
              ? ([
                  ['Became external since the request', becameExternal],
                ] as Fact[])
              : []),
            ['Business unit', or(d.businessUnit)],
            ['Division', or(d.division)],
            ['Site', or(d.site)],
            ['Eligibility code', or(d.eligibilityCode)],
          ]}
        />
      </Part>
      <Part title="Earlier requests">
        {r.history.length === 0 ? (
          <Text as="p">No earlier request.</Text>
        ) : (
          <>
            <Text as="p">
              {`${plural(r.previousRequests, 'earlier request')}, ${
                r.previousRejections
              } rejected.`}
            </Text>
            <Box as="ul" m="0" pl="4">
              {r.history.map(h => (
                <li key={h.id} style={WRAPPED}>
                  <Text>
                    {`${day(h.createdAt)}, ${durationLabel(
                      durations,
                      h.duration,
                    )}: ${STATUSES[h.status]}`}
                    {h.decision?.reason ? `. Reason: ${h.decision.reason}` : ''}
                    {h.failureReason ? `. ${h.failureReason}` : ''}
                  </Text>
                </li>
              ))}
            </Box>
          </>
        )}
      </Part>
    </>
  );
}

export function RequestDetail(props: {
  id: number;
  durations: Durations;
  shadowMode: boolean;
  rejectionEmail: boolean;
  onBack: () => void;
  /** A call that may have decided the request ended. */
  onDecided?: () => void;
  /** The outcome of a call that ended after this request was left. */
  onLeftOutcome: (email: string, notice: Notice) => void;
}) {
  const { id, durations, shadowMode, rejectionEmail } = props;
  const api = useApi(gcaLicenseManagerApiRef);
  const read = useCallback(() => api.getApproval(id), [api, id]);
  const { data, error, stale, reload } = useLoad<ApprovalDetail>(read);
  const { seats, refresh } = useSeats();
  const shownHere = useRef(true);
  useEffect(() => {
    shownHere.current = true;
    return () => {
      shownHere.current = false;
    };
  }, []);
  const [deciding, setDeciding] = useState<'approve' | 'reject'>();
  const [notice, setNotice] = useState<Notice>();
  const [refusal, setRefusal] = useState<ErrorText>();
  const unanswered = useRef(false);

  const heading = useRef<HTMLHeadingElement>(null);
  const loaded = !!data;
  useEffect(() => {
    if (loaded) heading.current?.focus();
  }, [loaded]);
  const noticeRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (notice || refusal) noticeRef.current?.focus();
  }, [notice, refusal]);
  const trigger = useRef<HTMLButtonElement | null>(null);
  // Where the focus goes once a cancelled dialog is gone: never moved while one is open.
  const cancelled = useRef<'trigger' | 'heading'>();
  useEffect(() => {
    const to = cancelled.current;
    if (deciding || !to) return;
    cancelled.current = undefined;
    (to === 'heading' ? heading : trigger).current?.focus();
  }, [deciding]);

  const start = (kind: 'approve' | 'reject', button: EventTarget) => {
    trigger.current = button as HTMLButtonElement;
    setNotice(undefined);
    setRefusal(undefined);
    setDeciding(kind);
  };
  const readNow = () => {
    reload();
    refresh();
  };
  const decided = () => {
    readNow();
    props.onDecided?.();
  };
  const done = (next: Notice) => {
    if (shownHere.current) {
      setDeciding(undefined);
      setNotice(next);
      decided();
    } else props.onLeftOutcome(data?.userEmail ?? '', next);
  };
  const dialog = data
    ? {
        request: data,
        onCancel: (changed: boolean) => {
          setDeciding(undefined);
          // The dialog read a newer request than the page shows: the page reads it too, and the button that opened
          // the dialog is gone meanwhile.
          cancelled.current = changed ? 'heading' : 'trigger';
          if (changed) readNow();
        },
        onLost: () => {
          unanswered.current = true;
        },
        onChanged: () => {
          if (unanswered.current && shownHere.current) {
            setDeciding(undefined);
            setRefusal({ code: 'CONFLICT', message: '' });
            decided();
          } else
            done({
              kind: 'danger',
              refused: true,
              title:
                'This request changed while you were reading it: nothing was sent.',
            });
        },
        onRefused: (failure: ErrorText) => {
          if (shownHere.current) {
            setDeciding(undefined);
            setRefusal(failure);
            decided();
          } else
            props.onLeftOutcome(
              data.userEmail,
              refusalNotice(failure, undefined, unanswered.current),
            );
        },
        onUnread: (failure: ErrorText) =>
          done({
            kind: 'danger',
            refused: true,
            title: `The request could not be read again (${failure.code}): nothing was sent.`,
          }),
      }
    : undefined;
  let state: ReadState = 'read';
  if (stale || (!data && !error)) state = 'reading';
  else if (error) state = 'failed';
  const shown =
    notice ??
    (refusal
      ? refusalNotice(refusal, { state, request: data }, unanswered.current)
      : undefined);

  let body: ReactNode;
  if (!data) {
    body = error ? null : (
      <Text as="p" aria-busy="true">
        Loading the request…
      </Text>
    );
  } else {
    const waiting = isWaiting(data);
    const title = (
      <Text
        as="h2"
        variant="title-x-small"
        weight="bold"
        ref={heading}
        tabIndex={-1}
        style={{ overflowWrap: 'anywhere' }}
      >
        {data.userEmail}
      </Text>
    );
    // What was read before a decision is not shown as the request: no status, advice or button until read again.
    body =
      stale && !error ? (
        <>
          {title}
          <Text as="p" aria-busy="true">
            Reading the request again…
          </Text>
        </>
      ) : (
        <>
          {title}
          {data.own ? (
            <Alert
              role="note"
              status="info"
              icon
              title="This is your own request. You may decide on it; the audit log records it as yours."
            />
          ) : null}
          {data.renewal || data.licenseEndedAt ? (
            <Alert role="note" status="info" icon title={renewalNote(data)} />
          ) : null}
          {waiting && data.externalSinceRequest === true ? (
            <Alert
              role="note"
              status="warning"
              icon
              title="This account became external since the request: approving it takes your explicit confirmation."
            />
          ) : null}
          {data.decision?.decision === 'APPROVED' &&
          data.status === 'PENDING_ADMIN' ? (
            <Alert
              role="note"
              status="info"
              icon
              title={`Approved by ${data.decision.by} on ${day(
                data.decision.at,
              )}, being processed.`}
            />
          ) : null}
          <RequestFacts
            request={data}
            durations={durations}
            shadowMode={shadowMode}
            seats={seats}
          />
          {waiting ? (
            <Flex direction="column" gap="3">
              {shadowMode ? (
                <Alert
                  role="note"
                  status="info"
                  icon
                  title="Shadow mode is on: no request can be approved until the plugin assigns licenses."
                  description="This one keeps waiting and does not expire. It can be rejected."
                />
              ) : null}
              <Flex gap="2" style={{ flexWrap: 'wrap' }}>
                {shadowMode ? null : (
                  <Button
                    isDisabled={!!error}
                    onPress={e => start('approve', e.target)}
                  >
                    Approve…
                  </Button>
                )}
                <Button
                  variant="secondary"
                  isDisabled={!!error}
                  onPress={e => start('reject', e.target)}
                >
                  Reject…
                </Button>
              </Flex>
            </Flex>
          ) : null}
        </>
      );
  }

  return (
    <Flex direction="column" gap="3">
      <Flex>
        <Button size="small" variant="secondary" onPress={props.onBack}>
          Back to the requests
        </Button>
      </Flex>
      {shown ? (
        <Alert
          role={shown.refused ? 'alert' : 'status'}
          aria-label={shown.refused ? undefined : 'Outcome of the decision'}
          status={shown.kind}
          icon
          tabIndex={-1}
          ref={noticeRef}
          title={shown.title}
          description={shown.description}
        />
      ) : null}
      {error ? (
        <LoadError
          what="The request"
          error={error}
          old={!!data}
          retrying={stale}
          onRetry={reload}
        />
      ) : null}
      {body}
      {dialog && deciding === 'approve' ? (
        <ApproveDialog
          {...dialog}
          durations={durations}
          seats={seats}
          onDone={result => done(outcomeNotice(result))}
        />
      ) : null}
      {dialog && deciding === 'reject' ? (
        <RejectDialog
          {...dialog}
          shadowMode={shadowMode}
          rejectionEmail={rejectionEmail}
          onDone={() =>
            done({
              kind: 'success',
              title: 'Request rejected.',
              description: `The person reads the reason on My license${rejectionNotice(
                { shadowMode, rejectionEmail },
              )}`,
            })
          }
        />
      ) : null}
    </Flex>
  );
}
