/**
 * The views of the administration. A new one is one entry here: it gets its tab, its address
 * (`?view=admin&section=<id>`) and is shown to the holders of its permission only.
 */
import { gcaPermissions } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import type { AdminCapabilities } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import type { ReactNode } from 'react';
import type { GcaLicenseManagerApi } from '../api';
import { CodesView } from './CodesView';
import { DelayedView } from './DelayedView';
import { RequestsView } from './RequestsView';
import { WaitingView } from './WaitingView';

export interface AdminSection {
  id: string;
  label: string;
  /** Name of the permission that opens the view. */
  permission: string;
  /** How many items wait in the view, shown next to its name. */
  count?: (api: GcaLicenseManagerApi) => Promise<number>;
  render: (capabilities: AdminCapabilities, recount: () => void) => ReactNode;
}

export const ADMIN_SECTIONS: AdminSection[] = [
  {
    id: 'codes',
    label: 'Approved codes',
    permission: gcaPermissions.allowlistManage.name,
    render: c => (
      <CodesView codeLabel={c.codeLabel} shadowMode={c.shadowMode} />
    ),
  },
  {
    id: 'requests',
    label: 'Escalated requests',
    permission: gcaPermissions.approvalsManage.name,
    count: async api =>
      (await api.listApprovals({ limit: 1, offset: 0 })).total,
    render: (c, recount) => (
      <RequestsView
        durations={c.durations}
        shadowMode={c.shadowMode}
        rejectionEmail={c.rejectionEmail}
        onDecided={recount}
      />
    ),
  },
  {
    id: 'waiting',
    label: 'Waiting list',
    permission: gcaPermissions.queueManage.name,
    render: c => (
      <WaitingView shadowMode={c.shadowMode} closeEmail={c.closeEmail} />
    ),
  },
  {
    id: 'delayed',
    label: 'Delayed requests',
    permission: gcaPermissions.queueManage.name,
    render: c => (
      <DelayedView shadowMode={c.shadowMode} closeEmail={c.closeEmail} />
    ),
  },
];

export const allowedSections = (
  sections: AdminSection[],
  capabilities: AdminCapabilities | undefined,
) =>
  capabilities
    ? sections.filter(s => capabilities.permissions.includes(s.permission))
    : [];
