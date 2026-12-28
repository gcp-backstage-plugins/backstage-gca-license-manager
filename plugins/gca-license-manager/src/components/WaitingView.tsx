/** The waiting list, in serving order, and removals from it (issue #98, spec §5.2). */
import { useApi } from '@backstage/core-plugin-api';
import type { WaitingEntry } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import { useCallback } from 'react';
import { gcaLicenseManagerApiRef } from '../api';
import { EntriesView } from './EntriesView';
import {
  closeNotice,
  PRIORITY_WORDS,
  SOURCE_WORDS,
  toldBy,
  WAITING_WORDS,
} from './entryText';
import { day } from './format';

const serving = (e: WaitingEntry) =>
  e.servingPosition === null
    ? 'Passed over for now'
    : `Number ${e.servingPosition}`;

export function WaitingView(props: {
  shadowMode: boolean;
  closeEmail: boolean;
}) {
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
    }) => api.listWaiting({ limit, offset, ...filters }),
    [api],
  );
  const read = useCallback((id: number) => api.getWaiting(id), [api]);
  const exportUrl = useCallback(
    (filters: Record<string, string>) => api.waitingExportUrl(filters),
    [api],
  );
  return (
    <EntriesView<WaitingEntry>
      title="Waiting list"
      intro="Requests waiting for a seat, in the order they are served."
      what="The waiting list"
      empty={{
        title: 'Nobody is waiting',
        description: 'A request appears here when no seat can be given.',
      }}
      filters={[
        {
          key: 'waitingFor',
          label: 'Waiting for',
          all: 'Any reason',
          values: WAITING_WORDS,
        },
        {
          key: 'priorityClass',
          label: 'Priority',
          all: 'Any priority',
          values: PRIORITY_WORDS,
        },
        {
          key: 'source',
          label: 'Source',
          all: 'Any source',
          values: SOURCE_WORDS,
        },
      ]}
      load={load}
      read={read}
      exportUrl={exportUrl}
      exportName="gca-waiting-list.csv"
      facts={e => [
        ['Position they see', `Number ${e.position}`],
        ['Serving order', serving(e)],
        ['Waiting for', WAITING_WORDS[e.waitingFor]],
        ['Priority', PRIORITY_WORDS[e.priorityClass]],
        ['Source', SOURCE_WORDS[e.source]],
        ['Waiting since', day(e.waitingSince)],
        ...(e.approvedBy
          ? ([['Approved by', e.approvedBy]] as [string, string][])
          : []),
      ]}
      actions={() => [
        {
          label: 'Remove',
          title: e => `Remove ${e.userEmail} from the waiting list?`,
          confirm: 'Remove from the list',
          destructive: true,
          reasonLabel: 'Reason for the removal',
          consequences: () =>
            `The request is closed. If Google already gave the license, it is recorded instead. ${toldBy(
              props.shadowMode,
              props.closeEmail,
            )} They would have to ask again.`,
          run: async (e, reason) =>
            closeNotice(await api.removeWaiting(e.id, { reason })),
        },
      ]}
    />
  );
}
