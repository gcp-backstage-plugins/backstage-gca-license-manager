/**
 * The escalated requests waiting for a decision (issue #93, spec §5.1): a search by e-mail, filtered and paged cards
 * of two lines, and one request by its id (`&request=<id>`). No address goes into a URL or into the storage of the
 * browser: a search is sent in the body of its call (issue #138).
 */
import { useApi } from '@backstage/core-plugin-api';
import {
  Alert,
  Box,
  Button,
  Card,
  CardBody,
  Flex,
  Text,
  TextField,
} from '@backstage/ui';
import type { ApprovalRequest } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import {
  EmptyState,
  StatusChip,
} from '@gcp-backstage/backstage-plugin-gcp-core-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ApprovalsListQuery, gcaLicenseManagerApiRef } from '../api';
import {
  ACCOUNT_TYPES,
  DIRECTORY_OUTCOMES,
  directoryOutcome,
  durationLabel,
  Durations,
  expiry,
  or,
} from './approvalText';
import { ChoiceField } from './ChoiceField';
import { FieldAlert } from './FieldAlert';
import { LoadError } from './LoadError';
import { Notice, RequestDetail } from './RequestDetail';
import { CsvExport } from './CsvExport';
import { useExportUrl } from './useExportUrl';
import { useLoad } from './useLoad';

export const REQUESTS_PAGE_SIZE = 20;

const ANY = 'any';
const NO_FILTER = {
  search: '',
  accountType: ANY,
  directoryOutcome: ANY,
  duration: ANY,
  source: ANY,
  sort: 'oldest',
  businessUnit: '',
  division: '',
  site: '',
  from: '',
  to: '',
};
type Filters = typeof NO_FILTER;
type Query = Omit<ApprovalsListQuery, 'limit' | 'offset'>;

const SORTS: Record<string, Query> = {
  oldest: {},
  newest: { sort: 'escalatedAt', order: 'desc' },
  email: { sort: 'email' },
  duration: { sort: 'duration' },
};

const isDate = (value: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  !Number.isNaN(Date.parse(value)) &&
  new Date(value).toISOString().startsWith(value);

/** Only what is set is asked of the server. */
function toQuery(f: Filters): Query {
  const set: Record<string, string> = {};
  for (const key of [
    'accountType',
    'directoryOutcome',
    'duration',
    'source',
  ] as const)
    if (f[key] !== ANY) set[key] = f[key];
  for (const key of [
    'search',
    'businessUnit',
    'division',
    'site',
    'from',
    'to',
  ] as const)
    if (f[key].trim()) set[key] = f[key].trim();
  return { ...set, ...SORTS[f.sort] };
}

const choices = (all: string, values: Record<string, string>) => [
  { id: ANY, label: all },
  ...Object.entries(values).map(([id, label]) => ({ id, label })),
];

const TEXT_FILTERS = [
  ['businessUnit', 'Business unit'],
  ['division', 'Division'],
  ['site', 'Site'],
  ['from', 'Escalated from'],
  ['to', 'Escalated to'],
] as const;

function FilterForm(props: {
  durations: Durations;
  onApply: (query: Query) => void;
}) {
  const [filters, setFilters] = useState<Filters>(NO_FILTER);
  const [more, setMore] = useState(false);
  const [wrong, setWrong] = useState(false);
  const set = (key: keyof Filters) => (value: string) =>
    setFilters(f => ({ ...f, [key]: value }));
  const field = { flex: '1 1 12rem', minWidth: 0 } as const;
  return (
    <Card>
      <CardBody>
        <form
          aria-label="Filter the requests"
          onSubmit={e => {
            e.preventDefault();
            const bad = [filters.from, filters.to].some(
              v => v.trim() && !isDate(v.trim()),
            );
            setWrong(bad);
            if (!bad) props.onApply(toQuery(filters));
          }}
        >
          <Flex direction="column" gap="3">
            <Box style={{ maxWidth: '28rem' }}>
              <TextField
                label="Requester e-mail"
                placeholder="All of it, or a part"
                // Addresses are not to be remembered by the browser.
                autoComplete="off"
                value={filters.search}
                onChange={set('search')}
              />
            </Box>
            <Flex gap="3" style={{ flexWrap: 'wrap' }}>
              <ChoiceField
                style={field}
                label="Account type"
                value={filters.accountType}
                onChange={set('accountType')}
                options={choices('All accounts', ACCOUNT_TYPES)}
              />
              <ChoiceField
                style={field}
                label="Directory check"
                value={filters.directoryOutcome}
                onChange={set('directoryOutcome')}
                options={choices('Any result', {
                  ...DIRECTORY_OUTCOMES,
                  NONE: 'No directory check',
                })}
              />
              <ChoiceField
                style={field}
                label="Duration asked"
                value={filters.duration}
                onChange={set('duration')}
                options={choices(
                  'Any duration',
                  Object.fromEntries(
                    props.durations.map(d => [d.code, d.label]),
                  ),
                )}
              />
              <ChoiceField
                style={field}
                label="Source"
                value={filters.source}
                onChange={set('source')}
                options={choices('Any source', {
                  portal: 'This portal',
                  imported: 'Imported',
                })}
              />
              <ChoiceField
                style={field}
                label="Order"
                value={filters.sort}
                onChange={set('sort')}
                options={[
                  { id: 'oldest', label: 'Oldest first' },
                  { id: 'newest', label: 'Newest first' },
                  { id: 'email', label: 'By e-mail' },
                  { id: 'duration', label: 'By duration' },
                ]}
              />
            </Flex>
            {more ? (
              <Flex gap="3" style={{ flexWrap: 'wrap' }}>
                {TEXT_FILTERS.map(([key, label]) => (
                  <Box key={key} style={field}>
                    <TextField
                      label={label}
                      placeholder={
                        key === 'from' || key === 'to'
                          ? 'YYYY-MM-DD'
                          : undefined
                      }
                      value={filters[key]}
                      onChange={set(key)}
                    />
                  </Box>
                ))}
              </Flex>
            ) : null}
            {wrong ? (
              <FieldAlert id="gca-filter-error">
                Enter a date as YYYY-MM-DD.
              </FieldAlert>
            ) : null}
            <Flex gap="2" style={{ flexWrap: 'wrap' }}>
              <Button type="submit" size="small">
                Apply filters
              </Button>
              <Button
                size="small"
                variant="secondary"
                onPress={() => {
                  setFilters(NO_FILTER);
                  setWrong(false);
                  props.onApply({});
                }}
              >
                Clear filters
              </Button>
              <Button
                size="small"
                variant="tertiary"
                aria-expanded={more}
                onPress={() => setMore(!more)}
              >
                {more ? 'Fewer filters' : 'More filters'}
              </Button>
            </Flex>
          </Flex>
        </form>
      </CardBody>
    </Card>
  );
}

/** One value of a card, its label before it. */
function Item(props: { label: string; value: string; long?: boolean }) {
  return (
    <div
      style={{
        display: 'flex',
        gap: 'var(--bui-space-1)',
        minWidth: 0,
        // The reason takes what is left of its line, and is cut there: the detail has it whole.
        ...(props.long ? { flex: '1 1 14rem' } : {}),
      }}
    >
      <dt>
        <Text variant="body-small" color="secondary">
          {`${props.label}:`}
        </Text>
      </dt>
      <dd
        title={props.long ? props.value : undefined}
        style={{
          margin: 0,
          minWidth: 0,
          ...(props.long
            ? {
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }
            : {}),
        }}
      >
        <Text variant="body-small">{props.value}</Text>
      </dd>
    </div>
  );
}

/** Who asks, then why, what the check said, for how long and until when. */
function RequestCard(props: {
  request: ApprovalRequest;
  durations: Durations;
  shadowMode: boolean;
  onOpen: () => void;
}) {
  const r = props.request;
  return (
    <Card>
      <CardBody>
        <Flex direction="column" gap="2">
          <Flex align="center" justify="between" gap="2">
            <Flex
              align="center"
              gap="2"
              style={{ flexWrap: 'wrap', minWidth: 0 }}
            >
              <Text
                as="h3"
                variant="body-medium"
                weight="bold"
                style={{ overflowWrap: 'anywhere' }}
              >
                {r.userEmail}
              </Text>
              {r.own ? (
                <StatusChip status="grey" label="Your own request" />
              ) : null}
              {r.renewal ? <StatusChip status="grey" label="Renewal" /> : null}
              {r.licenseEndedAt ? (
                <StatusChip status="amber" label="License ended" />
              ) : null}
              {r.directory.accountType === 'external' ? (
                <StatusChip status="amber" label="External account" />
              ) : null}
            </Flex>
            <Button
              size="small"
              variant="secondary"
              id={`gca-open-${r.id}`}
              aria-label={`Open the request of ${r.userEmail}`}
              onPress={props.onOpen}
              style={{ flexShrink: 0 }}
            >
              Open
            </Button>
          </Flex>
          <dl
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              columnGap: 'var(--bui-space-4)',
              rowGap: 'var(--bui-space-1)',
              margin: 0,
            }}
          >
            <Item label="Reason" value={or(r.escalation.reason)} long />
            <Item label="Check" value={directoryOutcome(r)} />
            <Item
              label="Duration"
              value={durationLabel(props.durations, r.duration)}
            />
            <Item label="Expires" value={expiry(r, props.shadowMode)} />
          </dl>
        </Flex>
      </CardBody>
    </Card>
  );
}

/** What an empty list says; of a person searched for, only that no request of theirs waits. */
function nothing(query: Query, filtered: boolean) {
  if (query.search)
    return {
      title: 'No waiting request for this person',
      description: 'Check the address, or clear the filters.',
    };
  if (filtered)
    return {
      title: 'No waiting request matches these filters',
      description: 'Clear the filters to see every waiting request.',
    };
  return {
    title: 'No request is waiting',
    description:
      'A request appears here when someone refused by the directory check asks for an exception.',
  };
}

export function RequestsView(props: {
  durations: Durations;
  shadowMode: boolean;
  rejectionEmail: boolean;
  /** A decision may have changed how many requests wait. */
  onDecided?: () => void;
}) {
  const api = useApi(gcaLicenseManagerApiRef);
  const [params, setParams] = useSearchParams();
  const asked = params.get('request');
  const openId = asked && /^\d{1,15}$/.test(asked) ? Number(asked) : undefined;
  const [query, setQuery] = useState<Query>({});
  const [offset, setOffset] = useState(0);
  const exportUrl = useCallback(
    // The address of a file never holds a search: none is offered while one is set.
    ({ search: _, ...filters }: Query) => api.approvalsExportUrl(filters),
    [api],
  );
  const csvUrl = useExportUrl(exportUrl, query);
  const read = useCallback(
    () => api.listApprovals({ limit: REQUESTS_PAGE_SIZE, offset, ...query }),
    [api, offset, query],
  );
  const { data, error, stale, reload } = useLoad(read);
  // The outcome of a decision whose request was left before the answer (back button of the browser).
  const [late, setLate] = useState<Notice & { id: number; count: number }>();
  const lateRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (late) lateRef.current?.focus();
  }, [late]);
  const leftOutcome = (id: number, email: string, notice: Notice) => {
    setLate(last => ({
      ...notice,
      title: `Request of ${email}: ${notice.title}`,
      id,
      count: (last?.count ?? 0) + 1,
    }));
    reload();
    props.onDecided?.();
  };

  const open = (id: number | undefined) =>
    setParams(current => {
      const next = new URLSearchParams(current);
      if (id === undefined) next.delete('request');
      else next.set('request', String(id));
      return next;
    });

  // Back from a request: the list is read again, then the card left takes the focus, or the list if it is gone.
  const left = useRef<number>();
  const [returned, setReturned] = useState<number>();
  const position = useRef<HTMLDivElement>(null);
  const paged = useRef(false);
  useEffect(() => {
    if (openId !== undefined) {
      left.current = openId;
      setReturned(undefined);
    } else if (left.current !== undefined) {
      const id = left.current;
      left.current = undefined;
      reload().then(() => setReturned(id));
    }
  }, [openId, reload]);
  useEffect(() => {
    if (returned === undefined || !data) return;
    const card = document.getElementById(`gca-open-${returned}`);
    (card ?? position.current)?.focus();
    setReturned(undefined);
  }, [returned, data]);
  useEffect(() => {
    if (!paged.current || !data?.items.length) return;
    paged.current = false;
    position.current?.querySelector('p')?.focus();
  }, [data]);
  // The last requests of the last page were decided: show the page before.
  useEffect(() => {
    if (data && data.offset > 0 && data.items.length === 0)
      setOffset(Math.max(0, data.offset - REQUESTS_PAGE_SIZE));
  }, [data]);

  const page = (to: number) => {
    paged.current = true;
    setOffset(to);
  };
  const filtered = Object.keys(query).some(k => k !== 'sort' && k !== 'order');

  // What a failed read leaves is shown, told as read earlier.
  const requests = !stale || error ? data : undefined;
  let list;
  if (!requests) {
    list = error ? null : (
      <Text as="p" aria-busy="true">
        Loading the requests…
      </Text>
    );
  } else if (requests.total === 0) {
    list = (
      <div ref={position} tabIndex={-1}>
        <EmptyState {...nothing(query, filtered)} />
      </div>
    );
  } else {
    list = (
      <Flex direction="column" gap="3">
        <div ref={position} tabIndex={-1}>
          <Text as="p" color="secondary" aria-live="polite" tabIndex={-1}>
            {`Requests ${requests.offset + 1} to ${
              requests.offset + requests.items.length
            } of ${requests.total}`}
          </Text>
        </div>
        <ul
          style={{
            listStyle: 'none',
            margin: 0,
            padding: 0,
            display: 'grid',
            // Never wider than the page: a long reason is cut, not the card widened.
            gridTemplateColumns: 'minmax(0, 1fr)',
            gap: 'var(--bui-space-2)',
          }}
        >
          {requests.items.map(r => (
            <li key={r.id}>
              <RequestCard
                request={r}
                durations={props.durations}
                shadowMode={props.shadowMode}
                onOpen={() => {
                  setLate(undefined);
                  open(r.id);
                }}
              />
            </li>
          ))}
        </ul>
        <Flex gap="2">
          <Button
            size="small"
            variant="secondary"
            isDisabled={requests.offset === 0}
            onPress={() =>
              page(Math.max(0, requests.offset - REQUESTS_PAGE_SIZE))
            }
          >
            Previous page
          </Button>
          <Button
            size="small"
            variant="secondary"
            isDisabled={
              requests.offset + requests.items.length >= requests.total
            }
            onPress={() => page(requests.offset + REQUESTS_PAGE_SIZE)}
          >
            Next page
          </Button>
        </Flex>
      </Flex>
    );
  }

  return (
    <section aria-label="Escalated requests">
      <Flex direction="column" gap="4">
        {late ? (
          <Alert
            role={late.refused ? 'alert' : 'status'}
            aria-label={late.refused ? undefined : 'Outcome of the decision'}
            status={late.kind}
            icon
            tabIndex={-1}
            ref={lateRef}
            title={late.title}
            description={late.description}
          />
        ) : null}
        {openId === undefined ? (
          <Flex direction="column" gap="1">
            <Text as="h2" variant="title-x-small" weight="bold">
              Escalated requests
            </Text>
            <Text as="p" color="secondary">
              People refused by the directory check who ask for an exception.
            </Text>
          </Flex>
        ) : (
          <RequestDetail
            // Read anew when a call left behind ends on the request shown.
            key={`${openId}-${late?.id === openId ? late?.count : 0}`}
            id={openId}
            durations={props.durations}
            shadowMode={props.shadowMode}
            rejectionEmail={props.rejectionEmail}
            onBack={() => {
              setLate(undefined);
              open(undefined);
            }}
            onDecided={props.onDecided}
            onLeftOutcome={(email, notice) =>
              leftOutcome(openId, email, notice)
            }
          />
        )}
        {/* Kept mounted, hidden, so that the filters and the page survive a visit to a request. */}
        <Box style={openId === undefined ? undefined : { display: 'none' }}>
          <Flex direction="column" gap="4">
            <FilterForm
              durations={props.durations}
              onApply={next => {
                setOffset(0);
                setQuery(next);
              }}
            />
            {query.search ? (
              <Text as="p" variant="body-small" color="secondary">
                The CSV file takes no search by e-mail: clear the filters to
                export.
              </Text>
            ) : null}
            {csvUrl && !query.search ? (
              <Flex>
                <CsvExport url={csvUrl} filename="gca-escalated-requests.csv" />
              </Flex>
            ) : null}
            {error ? (
              <LoadError
                what="The requests"
                error={error}
                old={!!requests}
                retrying={stale}
                takeFocus={paged.current}
                onRetry={reload}
              />
            ) : null}
            {list}
          </Flex>
        </Box>
      </Flex>
    </section>
  );
}
