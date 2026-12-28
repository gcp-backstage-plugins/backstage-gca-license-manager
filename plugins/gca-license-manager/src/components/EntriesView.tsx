/**
 * A list of requests an administrator acts on, the waiting list and the delayed ones (issues #98 and #99): filtered
 * and paged cards, a CSV export of every matching row, and actions confirmed in a dialog. After an action the list is
 * read again, and nothing read before it is shown meanwhile.
 */
import {
  Alert,
  Box,
  Button,
  Card,
  CardBody,
  Flex,
  Text,
  TextAreaField,
} from '@backstage/ui';
import {
  cleanFreeText,
  ESCALATION_REASON_MAX,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import {
  EmptyState,
  StatusChip,
} from '@gcp-backstage/backstage-plugin-gcp-core-react';
import { ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { ChoiceField } from './ChoiceField';
import { DecisionDialog } from './DecisionDialogs';
import { Fact, Facts } from './Facts';
import { FieldAlert } from './FieldAlert';
import { useTellLeftOutcome } from './LeftOutcomes';
import {
  changedNothing,
  errorText,
  ErrorText,
  readAgain,
  ReadState,
} from './format';
import { LoadError } from './LoadError';
import { CsvExport } from './CsvExport';
import { useExportUrl } from './useExportUrl';
import { useLoad } from './useLoad';
import { useLostAnswer } from './useLostAnswer';
import { recordedWords } from './entryText';
import type { EntryState } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';

export const ENTRIES_PAGE_SIZE = 20;
const ANY = 'any';
const CONSEQUENCES = 'gca-decision-text';

export interface Entry {
  id: number;
  userEmail: string;
  own: boolean;
}

export interface Filter {
  key: string;
  label: string;
  all: string;
  values: Record<string, string>;
}

/** An entry is open while it can still be acted on: waiting, or delayed. */
const isOpen = (state: EntryState) =>
  state.state === 'WAITING' || state.state === 'PENDING';

/** What one action on an entry asks before it runs, and what it does. */
export interface Action<T extends Entry> {
  label: string;
  title: (entry: T) => string;
  confirm: string;
  consequences: (entry: T) => string;
  destructive?: boolean;
  /** Whether the entry, still open, shows that this action was recorded. */
  recorded?: (entry: T, now: EntryState) => boolean;
  /** Asks for a reason, under this label; the requester reads it. */
  reasonLabel?: string;
  run: (
    entry: T,
    reason: string,
  ) => Promise<{ kind: 'success' | 'info'; title: string }>;
}

interface Notice {
  kind: 'success' | 'info' | 'danger';
  title: string;
  description?: string;
  refused?: boolean;
  /** The read that follows tells what became of the request. */
  unknown?: boolean;
}

/** A refusal the dialog can show and keep: nothing about the entry changed. */
const staysOpen = (error: ErrorText) =>
  ['UPSTREAM_UNAVAILABLE', 'FORBIDDEN', 'INVALID_REQUEST', 'LOCKED'].includes(
    error.code,
  );

const words = (error: ErrorText) =>
  error.code === 'FORBIDDEN'
    ? `You do not have permission to do this. (${error.code})`
    : `${error.message} (${error.code})`;

function failureNotice(failure: ErrorText): Notice {
  if (!changedNothing(failure))
    return {
      kind: 'danger',
      refused: true,
      unknown: true,
      title: `We do not know whether it was done (${failure.code}).`,
    };
  return {
    kind: 'danger',
    refused: true,
    title: `Nothing was changed (${failure.code}): ${failure.message}`,
  };
}

function ActionDialog<T extends Entry>(props: {
  action: Action<T>;
  entry: T;
  onCancel: () => void;
  onDone: (notice: Notice) => void;
  /** The entry as it is recorded now, read by its id. */
  read: (id: number) => Promise<EntryState>;
  /** An answer about this entry was lost, in this dialog or an earlier one. */
  unanswered: () => boolean;
  onLost: () => void;
}) {
  const { action, entry } = props;
  const [reason, setReason] = useState('');
  const [problem, setProblem] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ErrorText>();
  const inFlight = useRef(false);
  // The view may be left while the action runs: its outcome is then told by the page.
  const tellLeft = useTellLeftOutcome();
  const shown = useRef(true);
  useEffect(() => {
    shown.current = true;
    return () => {
      shown.current = false;
    };
  }, []);
  const told = (notice: Notice) => {
    if (shown.current) props.onDone(notice);
    else
      tellLeft({
        kind: notice.kind,
        title: `Request of ${entry.userEmail}: ${notice.title}`,
        description: notice.unknown
          ? 'Check it in the list before you act again.'
          : notice.description,
      });
  };
  const now = useRef<EntryState>();
  const stillToDo = async () => {
    const state = await props.read(entry.id);
    now.current = state;
    return isOpen(state) && !action.recorded?.(entry, state);
  };
  const { lost, look, forget } = useLostAnswer({
    stillToDo,
    settled: ({ failure }) =>
      told(
        now.current
          ? {
              ...failureNotice(failure),
              unknown: false,
              description: `Read again: ${recordedWords(now.current)}`,
            }
          : failureNotice(failure),
      ),
  });
  /** A CONFLICT after a lost answer: what is recorded says whether it is decided, perhaps by that try. */
  const decided = async (failure: ErrorText): Promise<Notice | undefined> => {
    if (failure.code !== 'CONFLICT' || !props.unanswered()) return undefined;
    let still = true;
    try {
      still = await stillToDo();
    } catch {
      // Not read: nothing is claimed.
    }
    if (still)
      return {
        kind: 'danger',
        refused: true,
        title: `The server answered (CONFLICT): ${failure.message}`,
        description: 'Whether your first try was done is not known.',
      };
    return {
      kind: 'info',
      refused: true,
      title: `This request is already decided: ${recordedWords(now.current!)}`,
      description: 'It may be your own first try, whose answer was lost.',
    };
  };
  const field = useRef<HTMLDivElement>(null);
  const focusField = () => field.current?.querySelector('textarea')?.focus();
  useEffect(() => {
    field.current?.querySelector('textarea')?.focus();
  }, []);

  const submit = async () => {
    if (inFlight.current) return;
    const text = cleanFreeText(reason);
    if (action.reasonLabel) {
      let wrong: string | undefined;
      if (text === '') wrong = 'Write the reason.';
      else if (text.length > ESCALATION_REASON_MAX)
        wrong = `At most ${ESCALATION_REASON_MAX} characters.`;
      setProblem(wrong);
      if (wrong) {
        focusField();
        return;
      }
    }
    inFlight.current = true;
    setBusy(true);
    setError(undefined);
    forget();
    try {
      told(await action.run(entry, text));
    } catch (e) {
      const failure = errorText(e);
      if (shown.current && staysOpen(failure)) setError(failure);
      else if (shown.current && !changedNothing(failure)) {
        props.onLost();
        look(failure);
      } else told((await decided(failure)) ?? failureNotice(failure));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  return (
    <DecisionDialog
      title={action.title(entry)}
      confirm={action.confirm}
      destructive={action.destructive}
      ready
      busy={busy}
      error={error}
      errorWords={words}
      lost={lost}
      kind="action"
      onReadAgain={() => look(lost!.failure)}
      onCancel={() => {
        forget();
        if (lost) told(failureNotice(lost.failure));
        else props.onCancel();
      }}
      onSubmit={submit}
      focusCancel={!action.reasonLabel}
    >
      <div id={CONSEQUENCES}>
        <Text as="p">{action.consequences(entry)}</Text>
        {entry.own ? (
          <Text as="p">
            This is your own request: the audit log records it.
          </Text>
        ) : null}
      </div>
      {action.reasonLabel ? (
        <TextAreaField
          ref={field}
          label={action.reasonLabel}
          description={`Required, at most ${ESCALATION_REASON_MAX} characters.`}
          rows={4}
          value={reason}
          onChange={value => {
            setReason(value);
            setProblem(undefined);
          }}
          isReadOnly={busy}
          isInvalid={!!problem}
          validationBehavior="aria"
          aria-describedby={problem ? 'gca-reason-error' : undefined}
        />
      ) : null}
      {problem ? (
        <FieldAlert id="gca-reason-error">{problem}</FieldAlert>
      ) : null}
    </DecisionDialog>
  );
}

export function EntriesView<T extends Entry>(props: {
  title: string;
  intro: string;
  /** What the list holds, in "Loading the …" and "… could not be loaded". */
  what: string;
  empty: { title: string; description: string };
  filters: Filter[];
  load: (query: {
    limit: number;
    offset: number;
    filters: Record<string, string>;
  }) => Promise<{ items: T[]; total: number; offset: number }>;
  exportUrl: (filters: Record<string, string>) => Promise<string>;
  exportName: string;
  /** One entry as it is recorded now. */
  read: (id: number) => Promise<EntryState>;
  chips?: (entry: T) => ReactNode;
  facts: (entry: T) => Fact[];
  actions: (entry: T) => Action<T>[];
}) {
  const { load, exportUrl, filters: fields } = props;
  const [chosen, setChosen] = useState<Record<string, string>>({});
  const [offset, setOffset] = useState(0);
  const read = useCallback(
    () => load({ limit: ENTRIES_PAGE_SIZE, offset, filters: chosen }),
    [load, offset, chosen],
  );
  const { data, error, stale, reload } = useLoad(read);
  const [asked, setAsked] = useState<{ action: Action<T>; entry: T }>();
  const unanswered = useRef(new Set<number>());
  const [notice, setNotice] = useState<Notice>();
  const noticeRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (notice) noticeRef.current?.focus();
  }, [notice]);

  const url = useExportUrl(exportUrl, chosen);

  // The last entries of the last page are gone: show the page before.
  useEffect(() => {
    if (data && data.offset > 0 && data.items.length === 0)
      setOffset(Math.max(0, data.offset - ENTRIES_PAGE_SIZE));
  }, [data]);
  const position = useRef<HTMLDivElement>(null);
  const paged = useRef(false);
  useEffect(() => {
    if (!paged.current || !data?.items.length) return;
    paged.current = false;
    position.current?.querySelector('p')?.focus();
  }, [data]);
  const page = (to: number) => {
    paged.current = true;
    setOffset(to);
  };

  let readState: ReadState = 'read';
  if (stale || (!data && !error)) readState = 'reading';
  else if (error) readState = 'failed';
  // What a failed read leaves is shown, told as read earlier, and nothing is done on it.
  const entries = !stale || error ? data : undefined;
  const filtered = Object.keys(chosen).length > 0;

  let list;
  if (!entries) {
    list = error ? null : (
      <Text as="p" aria-busy="true">
        {`Loading ${props.what.toLowerCase()}…`}
      </Text>
    );
  } else if (entries.total === 0) {
    list = (
      <EmptyState
        title={filtered ? 'Nothing matches these filters' : props.empty.title}
        description={
          filtered
            ? 'Choose other filters to see more.'
            : props.empty.description
        }
      />
    );
  } else {
    list = (
      <Flex direction="column" gap="3">
        <div ref={position}>
          <Text as="p" color="secondary" aria-live="polite" tabIndex={-1}>
            {`Requests ${entries.offset + 1} to ${
              entries.offset + entries.items.length
            } of ${entries.total}`}
          </Text>
        </div>
        <ul
          style={{
            listStyle: 'none',
            margin: 0,
            padding: 0,
            display: 'grid',
            gap: 'var(--bui-space-3)',
          }}
        >
          {entries.items.map(entry => (
            <li key={entry.id}>
              <Card>
                <CardBody>
                  <Flex direction="column" gap="3">
                    <Flex align="center" gap="2" style={{ flexWrap: 'wrap' }}>
                      <Text
                        as="h3"
                        variant="body-large"
                        weight="bold"
                        style={{ overflowWrap: 'anywhere' }}
                      >
                        {entry.userEmail}
                      </Text>
                      {entry.own ? (
                        <StatusChip status="grey" label="Your own request" />
                      ) : null}
                      {props.chips?.(entry)}
                    </Flex>
                    <Facts rows={props.facts(entry)} />
                    <Flex gap="2" style={{ flexWrap: 'wrap' }}>
                      {props.actions(entry).map(action => (
                        <Button
                          key={action.label}
                          size="small"
                          variant="secondary"
                          destructive={action.destructive}
                          isDisabled={!!error}
                          aria-label={`${action.label} ${entry.userEmail}`}
                          onPress={() => {
                            setNotice(undefined);
                            setAsked({ action, entry });
                          }}
                        >
                          {`${action.label}…`}
                        </Button>
                      ))}
                    </Flex>
                  </Flex>
                </CardBody>
              </Card>
            </li>
          ))}
        </ul>
        <Flex gap="2">
          <Button
            size="small"
            variant="secondary"
            isDisabled={entries.offset === 0}
            onPress={() =>
              page(Math.max(0, entries.offset - ENTRIES_PAGE_SIZE))
            }
          >
            Previous page
          </Button>
          <Button
            size="small"
            variant="secondary"
            isDisabled={entries.offset + entries.items.length >= entries.total}
            onPress={() => page(entries.offset + ENTRIES_PAGE_SIZE)}
          >
            Next page
          </Button>
        </Flex>
      </Flex>
    );
  }

  return (
    <section aria-label={props.title}>
      <Flex direction="column" gap="4">
        {notice ? (
          <Alert
            role={notice.refused ? 'alert' : 'status'}
            aria-label={notice.refused ? undefined : 'Outcome of the action'}
            status={notice.kind}
            icon
            tabIndex={-1}
            ref={noticeRef}
            title={notice.title}
            description={
              notice.unknown ? readAgain(readState) : notice.description
            }
          />
        ) : null}
        <Flex direction="column" gap="1">
          <Text as="h2" variant="title-x-small" weight="bold">
            {props.title}
          </Text>
          <Text as="p" color="secondary">
            {props.intro}
          </Text>
        </Flex>
        <Flex gap="3" align="end" style={{ flexWrap: 'wrap' }}>
          {fields.map(f => (
            <Box key={f.key} style={{ flex: '1 1 12rem', minWidth: 0 }}>
              <ChoiceField
                label={f.label}
                value={chosen[f.key] ?? ANY}
                onChange={value => {
                  setOffset(0);
                  setChosen(current => {
                    const next = { ...current, [f.key]: value };
                    if (value === ANY) delete next[f.key];
                    return next;
                  });
                }}
                options={[
                  { id: ANY, label: f.all },
                  ...Object.entries(f.values).map(([id, label]) => ({
                    id,
                    label,
                  })),
                ]}
              />
            </Box>
          ))}
          {url ? <CsvExport url={url} filename={props.exportName} /> : null}
        </Flex>
        {error ? (
          <LoadError
            what={props.what}
            error={error}
            old={!!entries}
            retrying={stale}
            takeFocus={paged.current}
            onRetry={reload}
          />
        ) : null}
        {list}
      </Flex>
      {asked ? (
        <ActionDialog
          action={asked.action}
          entry={asked.entry}
          read={props.read}
          unanswered={() => unanswered.current.has(asked.entry.id)}
          onLost={() => unanswered.current.add(asked.entry.id)}
          onCancel={() => setAsked(undefined)}
          onDone={outcome => {
            setAsked(undefined);
            setNotice(outcome);
            reload();
          }}
        />
      ) : null}
    </section>
  );
}
