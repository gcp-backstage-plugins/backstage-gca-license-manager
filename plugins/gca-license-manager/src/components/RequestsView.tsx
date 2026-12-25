/**
 * The escalated requests waiting for a decision (issue #93, spec §5.1): filtered and paged cards, and one request by
 * its id (`&request=<id>`). No address goes into a URL or into the storage of the browser, so there is no search by
 * e-mail.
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
  CsvExportButton,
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
  licenseEnd,
  or,
} from './approvalText';
import { ChoiceField } from './ChoiceField';
import { Fact, Facts } from './Facts';
import { FieldAlert } from './FieldAlert';
import { day } from './format';
import { LoadError } from './LoadError';
import { Notice, RequestDetail } from './RequestDetail';
import { useExportUrl } from './useExportUrl';
import { useLoad } from './useLoad';

export const REQUESTS_PAGE_SIZE = 20;

const ANY = 'any';
const NO_FILTER = {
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
  for (const key of ['businessUnit', 'division', 'site', 'from', 'to'] as const)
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
        <Flex direction="column" gap="3">
          <Flex align="center" gap="2" style={{ flexWrap: 'wrap' }}>
            <Text
              as="h3"
              variant="body-large"
              weight="bold"
              style={{ overflowWrap: 'anywhere' }}
            >
              {r.userEmail}
            </Text>
            {r.own ? (
              <StatusChip status="grey" label="Your own request" />
            ) : null}
            {r.renewal ? <StatusChip status="grey" label="Renewal" /> : null}
            {r.directory.accountType === 'external' ? (
              <StatusChip status="amber" label="External account" />
            ) : null}
          </Flex>
          <Facts
            rows={[
              ['Reason', or(r.escalation.reason)],
              ['What the requester was told', or(r.directory.reason)],
              ['Directory check', directoryOutcome(r)],
              ['Duration asked', durationLabel(props.durations, r.duration)],
              ...(r.renewal
                ? ([
                    ['License runs out', licenseEnd(r.renewal.licenseEndsAt)],
                  ] as Fact[])
                : []),
              ['Escalated on', or(day(r.escalatedAt))],
              [
                r.renewal ? 'Request expires on' : 'Expires on',
                expiry(r, props.shadowMode),
              ],
              [
                'Earlier requests',
                `${r.previousRequests}, ${r.previousRejections} rejected`,
              ],
            ]}
          />
          <Flex>
            <Button
              size="small"
              variant="secondary"
              id={`gca-open-${r.id}`}
              aria-label={`Open the request of ${r.userEmail}`}
              onPress={props.onOpen}
            >
              Open the request
            </Button>
          </Flex>
        </Flex>
      </CardBody>
    </Card>
  );
}

export function RequestsView(props: {
  durations: Durations;
  shadowMode: boolean;
  rejectionEmail: boolean;
}) {
  const api = useApi(gcaLicenseManagerApiRef);
  const [params, setParams] = useSearchParams();
  const asked = params.get('request');
  const openId = asked && /^\d{1,15}$/.test(asked) ? Number(asked) : undefined;
  const [query, setQuery] = useState<Query>({});
  const [offset, setOffset] = useState(0);
  const exportUrl = useCallback(
    (filters: Query) => api.approvalsExportUrl(filters),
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

  let list;
  if (error) {
    list = <LoadError what="The requests" error={error} onRetry={reload} />;
  } else if (!data || stale) {
    list = (
      <Text as="p" aria-busy="true">
        Loading the requests…
      </Text>
    );
  } else if (data.total === 0) {
    list = (
      <div ref={position} tabIndex={-1}>
        <EmptyState
          title={
            filtered
              ? 'No waiting request matches these filters'
              : 'No request is waiting'
          }
          description={
            filtered
              ? 'Clear the filters to see every waiting request.'
              : 'A request appears here when someone refused by the directory check asks for an exception.'
          }
        />
      </div>
    );
  } else {
    list = (
      <Flex direction="column" gap="3">
        <div ref={position} tabIndex={-1}>
          <Text as="p" color="secondary" aria-live="polite" tabIndex={-1}>
            {`Requests ${data.offset + 1} to ${
              data.offset + data.items.length
            } of ${data.total}`}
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
          {data.items.map(r => (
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
            isDisabled={data.offset === 0}
            onPress={() => page(Math.max(0, data.offset - REQUESTS_PAGE_SIZE))}
          >
            Previous page
          </Button>
          <Button
            size="small"
            variant="secondary"
            isDisabled={data.offset + data.items.length >= data.total}
            onPress={() => page(data.offset + REQUESTS_PAGE_SIZE)}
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
            {csvUrl ? (
              <Flex>
                <CsvExportButton
                  url={csvUrl}
                  filename="gca-escalated-requests.csv"
                />
              </Flex>
            ) : null}
            {list}
          </Flex>
        </Box>
      </Flex>
    </section>
  );
}
