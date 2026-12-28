/**
 * The two decisions on a waiting request (issues #26, #92 and #93). Each dialog reads the request again before it can
 * confirm, so that nothing is decided on what was read long ago; it sends one call however often it is pressed.
 */
import { useApi } from '@backstage/core-plugin-api';
import {
  Alert,
  Box,
  Button,
  Checkbox,
  Dialog,
  DialogBody,
  DialogFooter,
  DialogHeader,
  Flex,
  Text,
  TextAreaField,
} from '@backstage/ui';
import {
  ApprovalDetail,
  ApprovalResult,
  cleanFreeText,
  ESCALATION_REASON_MAX,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import { ReactNode, useEffect, useRef, useState } from 'react';
import { gcaLicenseManagerApiRef } from '../api';
import {
  Durations,
  durationLabel,
  extendsLicense,
  isWaiting,
  renewalNote,
  renewedUntil,
} from './approvalText';
import { ChoiceField } from './ChoiceField';
import { FieldAlert } from './FieldAlert';
import { changedNothing, day, errorText, ErrorText } from './format';
import { useAlertDialog } from './useAlertDialog';
import { Lost, lostText, useLostAnswer } from './useLostAnswer';

const FORM = 'gca-decision-form';
const CONSEQUENCES = 'gca-decision-text';

export interface DecisionProps {
  /** The request as read when the dialog was opened. */
  request: ApprovalDetail;
  /** `changed`: the request read again by the dialog differs from the one given. */
  onCancel: (changed: boolean) => void;
  /** The request is not waiting anymore: decided, expired or withdrawn since it was read. */
  onChanged: () => void;
  /** The decision was refused, or nothing says what was done with it: the request is to be read again. */
  onRefused: (error: ErrorText) => void;
  /** The request could not be read again before the decision: nothing is decided on what was read before. */
  onUnread: (error: ErrorText) => void;
  /** An answer was lost: a later CONFLICT may be about that very try. */
  onLost?: () => void;
}

/** A refusal the dialog can show and keep: nothing about the request changed. */
const staysOpen = (error: ErrorText) =>
  ['UPSTREAM_UNAVAILABLE', 'FORBIDDEN', 'INVALID_REQUEST', 'LOCKED'].includes(
    error.code,
  );

function dialogError(error: ErrorText): string {
  if (error.code === 'UPSTREAM_UNAVAILABLE')
    return `The directory is unavailable: nothing was decided. Try again later. (${error.code})`;
  if (error.code === 'LOCKED')
    return `Many requests are being processed: nothing was decided. Approve again in a minute. (${error.code})`;
  if (error.code === 'FORBIDDEN')
    return `You do not have permission to decide on requests. (${error.code})`;
  return `${error.message} (${error.code})`;
}

/** "request", or "renewal" for one that asks to extend a license. */
const noun = (request: ApprovalDetail) =>
  request.renewal ? 'renewal' : 'request';

/** What approving does: an extension takes no seat; anything else a seat or a place in the waiting list. */
function approvalEffect(request: ApprovalDetail, seats: string): string {
  const end = renewedUntil(request);
  if (request.renewal?.renewedSince) return renewalNote(request)!;
  if (end && Date.parse(end) > Date.now())
    return `Approving extends the license, which runs out on ${day(
      end,
    )}, by the duration chosen.`;
  // An expired license, or one that has ended: said as on the page.
  if (end) return renewalNote(request)!;
  const gets = `The person gets a license, or a place in the waiting list when no seat can be given. ${seats}`;
  // Its license has ended: the server refuses, and another request replaces it.
  if (request.renewal) return renewalNote(request)!;
  const note = renewalNote(request);
  return note ? `${note} ${gets}` : gets;
}

/** Reads the request again and runs the decision once. */
function useDecision(props: DecisionProps) {
  const api = useApi(gcaLicenseManagerApiRef);
  const [fresh, setFresh] = useState<ApprovalDetail>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ErrorText>();
  const inFlight = useRef(false);
  const latest = useRef(props);
  latest.current = props;
  /** Something was written or chosen: a failed read keeps the dialog, so that it is not lost. */
  const entered = useRef(false);
  const shown = useRef(true);
  const { id } = props.request;
  const read = async () => {
    const now = await api.getApproval(id);
    if (isWaiting(now)) setFresh(now);
    return isWaiting(now);
  };
  const { lost, look, forget } = useLostAnswer({
    stillToDo: read,
    settled: ({ failure, sent }) => {
      if (sent) latest.current.onRefused(failure);
      else latest.current.onChanged();
    },
  });
  useEffect(() => {
    let open = true;
    shown.current = true;
    api.getApproval(id).then(
      now => {
        if (!open) return;
        if (isWaiting(now)) setFresh(now);
        else latest.current.onChanged();
      },
      e => {
        if (!open) return;
        if (entered.current) look(errorText(e), false);
        else latest.current.onUnread(errorText(e));
      },
    );
    return () => {
      open = false;
      shown.current = false;
    };
    // `look` reads what it needs when it is called.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, id]);

  const run = async (
    decide: () => Promise<void>,
    handled?: (error: ErrorText) => boolean,
  ) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(undefined);
    forget();
    try {
      await decide();
    } catch (e) {
      const failure = errorText(e);
      // A dialog left by the back button of the browser shows nothing anymore: the page tells the failure.
      const gone = !shown.current;
      if (!gone && handled?.(failure)) return;
      if (!gone && staysOpen(failure)) setError(failure);
      else if (!gone && !changedNothing(failure)) {
        latest.current.onLost?.();
        look(failure);
      } else latest.current.onRefused(failure);
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  const cancel = () => {
    const sent = lost?.sent;
    forget();
    // Left without knowing: the page says it.
    if (lost && sent) props.onRefused(lost.failure);
    else
      props.onCancel(
        !!fresh && JSON.stringify(fresh) !== JSON.stringify(props.request),
      );
  };
  return {
    api,
    fresh,
    busy,
    error,
    run,
    cancel,
    entered,
    lost,
    readAgain: () => look(lost!.failure, lost!.sent),
    request: fresh ?? props.request,
  };
}

export function DecisionDialog(props: {
  title: string;
  confirm: string;
  destructive?: boolean;
  ready: boolean;
  busy: boolean;
  error: ErrorText | undefined;
  onCancel: () => void;
  onSubmit: () => void;
  /** Focus on *Cancel* when the dialog opens: the least destructive action (WAI-ARIA alert dialog pattern). */
  focusCancel?: boolean;
  /** How a failure kept in the dialog is told; the words of a decision on a request otherwise. */
  errorWords?: (error: ErrorText) => string;
  /** The answer of the call was lost, and what the read since found. */
  lost?: Lost;
  kind?: 'decision' | 'action';
  onReadAgain?: () => void;
  children: ReactNode;
}) {
  const { busy, error, ready, lost } = props;
  const body = useAlertDialog(CONSEQUENCES);
  const failure = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!busy && (error || lost)) failure.current?.focus();
  }, [busy, error, lost]);
  return (
    <Dialog
      isOpen
      onOpenChange={open => {
        if (!open && !busy) props.onCancel();
      }}
      isDismissable={false}
      isKeyboardDismissDisabled={busy}
      width={520}
    >
      <DialogHeader>
        <span style={{ overflowWrap: 'anywhere' }}>{props.title}</span>
      </DialogHeader>
      <DialogBody ref={body}>
        <form
          id={FORM}
          onSubmit={e => {
            e.preventDefault();
            props.onSubmit();
          }}
        >
          <Flex direction="column" gap="3">
            {props.children}
            {error ? (
              <Alert
                role="alert"
                status="danger"
                icon
                tabIndex={-1}
                ref={failure}
                title={(props.errorWords ?? dialogError)(error)}
              />
            ) : null}
            {lost ? (
              <Alert
                role="alert"
                status="danger"
                icon
                tabIndex={-1}
                ref={failure}
                title={lostText(lost, props.kind ?? 'decision')}
                customActions={
                  lost.found === 'failed' ? (
                    <Button
                      size="small"
                      variant="secondary"
                      onPress={props.onReadAgain}
                    >
                      Read again
                    </Button>
                  ) : undefined
                }
              />
            ) : null}
          </Flex>
        </form>
      </DialogBody>
      <DialogFooter>
        <Button
          variant="secondary"
          // eslint-disable-next-line jsx-a11y/no-autofocus
          autoFocus={props.focusCancel}
          isDisabled={busy}
          onPress={props.onCancel}
        >
          Cancel
        </Button>
        {/* Pending, not disabled: the focus stays on the button while the call runs. */}
        <Button
          type="submit"
          form={FORM}
          destructive={props.destructive}
          isPending={busy || lost?.found === 'reading' || (!ready && !lost)}
          isDisabled={lost?.found === 'failed'}
        >
          {props.confirm}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

export function ApproveDialog(
  props: DecisionProps & {
    durations: Durations;
    /** What the counters say of the seats, when known. */
    seats: string;
    onDone: (result: ApprovalResult) => void;
  },
) {
  const { durations } = props;
  const decision = useDecision(props);
  const { api, fresh, busy, error, run, cancel, request } = decision;
  const asked = props.request.duration;
  const offered = durations.some(d => d.code === asked);
  const [duration, setDuration] = useState(offered ? asked : '');
  const [refusedExternal, setRefusedExternal] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [missing, setMissing] = useState(false);
  const external = refusedExternal || request.externalSinceRequest === true;
  const box = useRef<HTMLDivElement>(null);
  const focusBox = () => box.current?.querySelector('input')?.focus();
  useEffect(() => {
    if (!busy && refusedExternal) focusBox();
  }, [busy, refusedExternal]);

  const submit = () => {
    if (!fresh) return;
    if (external && !acknowledged) {
      setMissing(true);
      focusBox();
      return;
    }
    run(
      async () =>
        props.onDone(
          await api.approveRequest(request.id, {
            duration,
            ...(external ? { acknowledgeExternal: true } : {}),
          }),
        ),
      failure => {
        if (failure.details?.reason !== 'external-since-request') return false;
        setRefusedExternal(true);
        return true;
      },
    );
  };

  return (
    <DecisionDialog
      title={`Approve the ${noun(request)} of ${request.userEmail}?`}
      confirm="Approve the request"
      ready={!!fresh}
      busy={busy}
      error={error}
      lost={decision.lost}
      onReadAgain={decision.readAgain}
      onCancel={cancel}
      onSubmit={submit}
      focusCancel
    >
      <div id={CONSEQUENCES}>
        <Text as="p">{approvalEffect(request, props.seats)}</Text>
        {request.own ? (
          <Text as="p">
            This is your own request: the audit log records it.
          </Text>
        ) : null}
      </div>
      <ChoiceField
        label="License duration"
        value={duration}
        onChange={value => {
          decision.entered.current = true;
          setDuration(value);
        }}
        isRequired
        options={durations.map(d => ({
          id: d.code,
          label: d.code === asked ? `${d.label} (asked)` : d.label,
        }))}
      />
      {offered ? null : (
        <Text as="p" variant="body-small" color="secondary">
          Asked: {durationLabel(durations, asked)}.
        </Text>
      )}
      {external ? (
        <Box ref={box}>
          <Alert
            role="note"
            status="warning"
            icon
            title="This account became external since the request."
          />
          <Box mt="2">
            <Checkbox
              isSelected={acknowledged}
              onChange={on => {
                setAcknowledged(on);
                setMissing(false);
              }}
              aria-describedby={missing ? 'gca-external-error' : undefined}
            >
              I confirm that this account, now external, may get a license.
            </Checkbox>
          </Box>
          {missing ? (
            <FieldAlert id="gca-external-error">
              Confirm that an external account may get a license.
            </FieldAlert>
          ) : null}
        </Box>
      ) : null}
    </DecisionDialog>
  );
}

/** The end of the sentence that says where the requester reads the reason of a rejection. */
export function rejectionNotice(settings: {
  shadowMode: boolean;
  rejectionEmail: boolean;
}): string {
  if (settings.shadowMode) return '; in shadow mode no e-mail is sent.';
  return settings.rejectionEmail
    ? ' and in an e-mail.'
    : '; no e-mail is sent for a rejection, its notification is switched off.';
}

export function RejectDialog(
  props: DecisionProps & {
    shadowMode: boolean;
    /** Whether a rejection is also told by e-mail (outside shadow mode). */
    rejectionEmail: boolean;
    onDone: (request: ApprovalDetail) => void;
  },
) {
  const decision = useDecision(props);
  const { api, fresh, busy, error, run, cancel, request } = decision;
  const [reason, setReason] = useState('');
  const [problem, setProblem] = useState<string>();
  const field = useRef<HTMLDivElement>(null);
  const focusField = () => field.current?.querySelector('textarea')?.focus();
  // The dialog opens on the reason, the one thing to write.
  useEffect(() => {
    field.current?.querySelector('textarea')?.focus();
  }, []);

  const submit = () => {
    if (!fresh) return;
    const text = cleanFreeText(reason);
    let wrong: string | undefined;
    if (text === '') wrong = 'Write the reason of the rejection.';
    else if (text.length > ESCALATION_REASON_MAX)
      wrong = `At most ${ESCALATION_REASON_MAX} characters.`;
    setProblem(wrong);
    if (wrong) {
      focusField();
      return;
    }
    run(async () =>
      props.onDone(await api.rejectRequest(request.id, { reason: text })),
    );
  };

  return (
    <DecisionDialog
      title={`Reject the ${noun(request)} of ${request.userEmail}?`}
      confirm="Reject the request"
      destructive
      ready={!!fresh}
      busy={busy}
      error={error}
      lost={decision.lost}
      onReadAgain={decision.readAgain}
      onCancel={cancel}
      onSubmit={submit}
    >
      <div id={CONSEQUENCES}>
        <Text as="p">
          The person will read this reason on My license
          {rejectionNotice(props)} A rejection cannot be undone: they would have
          to ask again.
        </Text>
        {extendsLicense(request) ? (
          <Text as="p">
            Their license is unchanged: it runs out on{' '}
            {day(renewedUntil(request))}.
          </Text>
        ) : null}
      </div>
      <TextAreaField
        ref={field}
        label="Reason for the rejection"
        description={`Required, at most ${ESCALATION_REASON_MAX} characters.`}
        rows={4}
        value={reason}
        onChange={value => {
          decision.entered.current = value !== '';
          setReason(value);
          setProblem(undefined);
        }}
        isReadOnly={busy}
        isInvalid={!!problem}
        validationBehavior="aria"
        aria-describedby={problem ? 'gca-reason-error' : undefined}
      />
      {problem ? (
        <FieldAlert id="gca-reason-error">{problem}</FieldAlert>
      ) : null}
    </DecisionDialog>
  );
}
