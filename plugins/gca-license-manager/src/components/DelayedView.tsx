/** The delayed and abandoned requests, retried or abandoned one by one (issue #99, spec §5.3). */
import { useApi } from '@backstage/core-plugin-api';
import type { DelayedEntry } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import { StatusChip } from '@gcp-backstage/backstage-plugin-gcp-core-react';
import { useCallback } from 'react';
import { gcaLicenseManagerApiRef } from '../api';
import { STATUSES } from './approvalText';
import { Action, EntriesView } from './EntriesView';
import { closeNotice, DELAYED_WORDS, STAGE_WORDS, toldBy } from './entryText';
import { Fact } from './Facts';
import { day, plural } from './format';

function facts(e: DelayedEntry): Fact[] {
  const rows: Fact[] = [
    ['Failing step', STAGE_WORDS[e.stage] ?? e.stage],
    ['Attempts', `${e.attempts} of ${e.maxAttempts}`],
    ['Last error', e.lastError ?? 'None recorded'],
    ['Delayed since', day(e.createdAt)],
  ];
  if (e.waitingFor) rows.push(['Waiting for', DELAYED_WORDS[e.waitingFor]]);
  else {
    rows.push(['Closed on', day(e.resolvedAt)]);
    rows.push(['The request is now', STATUSES[e.requestStatus]]);
  }
  if (e.closedBy) rows.push(['Closed by', e.closedBy]);
  if (e.closeReason) rows.push(['Reason given', e.closeReason]);
  return rows;
}

export function DelayedView(props: {
  shadowMode: boolean;
  closeEmail: boolean;
}) {
  const { shadowMode, closeEmail } = props;
  const api = useApi(gcaLicenseManagerApiRef);
  const load = useCallback(
    ({
      limit,
      offset,
      filters,
    }: {
      limit: number;
      offset: number;
      filters: Record<string, string>;
    }) => api.listDelayed({ limit, offset, ...filters }),
    [api],
  );
  const read = useCallback((id: number) => api.getDelayed(id), [api]);
  const exportUrl = useCallback(
    (filters: Record<string, string>) => api.delayedExportUrl(filters),
    [api],
  );
  const retry: Action<DelayedEntry> = {
    label: 'Retry now',
    title: e => `Retry the request of ${e.userEmail} now?`,
    confirm: 'Retry the request',
    recorded: (e, now) =>
      now.attempts !== e.attempts || now.lastAttemptAt !== e.lastAttemptAt,
    consequences: e =>
      `The step that failed is tried again at once. It counts as an attempt: the request fails after ${plural(
        e.maxAttempts,
        'attempt',
      )}.${
        e.attempts + 1 >= e.maxAttempts
          ? ' This is the last attempt: if Google does not answer it, the request is closed as failed.'
          : ''
      }`,
    run: async e => {
      const result = await api.retryDelayed(e.id);
      return {
        kind: result.outcome === 'ASSIGNED' ? 'success' : 'info',
        title: result.message,
      };
    },
  };
  const abandon: Action<DelayedEntry> = {
    label: 'Abandon',
    title: e => `Abandon the request of ${e.userEmail}?`,
    confirm: 'Abandon the request',
    destructive: true,
    reasonLabel: 'Reason for abandoning',
    consequences: () =>
      `The request is closed and its seat given back. If Google already gave the license, it is recorded instead. ${toldBy(
        shadowMode,
        closeEmail,
      )}`,
    run: async (e, reason) =>
      closeNotice(await api.abandonDelayed(e.id, { reason })),
  };
  return (
    <EntriesView<DelayedEntry>
      title="Delayed requests"
      intro="Requests Google did not answer in time, and those abandoned."
      what="The delayed requests"
      empty={{
        title: 'Nothing is delayed',
        description:
          'A request appears here when Google does not answer in time.',
      }}
      filters={[
        {
          key: 'state',
          label: 'State',
          all: 'Delayed and abandoned',
          values: { PENDING: 'Delayed', ABANDONED: 'Abandoned' },
        },
        {
          key: 'stage',
          label: 'Failing step',
          all: 'Any step',
          values: STAGE_WORDS,
        },
      ]}
      load={load}
      read={read}
      exportUrl={exportUrl}
      exportName="gca-delayed-requests.csv"
      chips={e =>
        e.state === 'ABANDONED' ? (
          <StatusChip status="grey" label="Abandoned" />
        ) : null
      }
      facts={facts}
      actions={e => {
        if (e.state !== 'PENDING') return [];
        return shadowMode ? [abandon] : [retry, abandon];
      }}
    />
  );
}
