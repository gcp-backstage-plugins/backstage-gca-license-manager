/**
 * REST client of the backend's end-user and administration routes (`/api/gca-license-manager/v1/me/*` and
 * `/v1/admin/*`, spec §9.2), through the discovery and the authenticated fetch of the host app. Errors carry the code
 * and details of the gcp-core error envelope `{ error: { code, message, details? } }`, `HTTP_<status>` without one,
 * `NETWORK` without an answer, or `INVALID_ANSWER` for a success that cannot be read.
 */
import {
  createApiRef,
  DiscoveryApi,
  FetchApi,
} from '@backstage/core-plugin-api';
import {
  AddCodesResult,
  AdminCapabilities,
  AllowedCodesPage,
  ApprovalDetail,
  ApprovalResult,
  ApprovalsPage,
  ApprovalsQuery,
  ApproveBody,
  BufferExportQuery,
  BufferQuery,
  CloseBody,
  CloseResult,
  DelayedPage,
  EntryState,
  DirectoryCheckBody,
  EscalateBody,
  GCA_LICENSE_MANAGER_PLUGIN_ID,
  MeStatus,
  QueueExportQuery,
  QueueQuery,
  RejectBody,
  RemoveCodesResult,
  RenewBody,
  RequestResult,
  RetryResult,
  WaitingPage,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';

/**
 * Paging, sort and filters of the waiting requests. A search by e-mail (`search`) is sent in the body of a `POST`: an
 * address is never put in a URL.
 *
 * @public
 */
export type ApprovalsListQuery = Partial<
  Omit<ApprovalsQuery, 'limit' | 'offset'>
> &
  Pick<ApprovalsQuery, 'limit' | 'offset'>;

/** @public */
export type ApprovalsExportFilters = Omit<
  ApprovalsListQuery,
  'limit' | 'offset' | 'search'
>;

/** @public */
export type QueueExportFilters = Omit<QueueExportQuery, 'delimiter'>;

/** @public */
export type BufferExportFilters = Omit<BufferExportQuery, 'delimiter'>;

/** @public */
export type QueueListQuery = QueueExportFilters &
  Pick<QueueQuery, 'limit' | 'offset'>;

/** @public */
export type BufferListQuery = BufferExportFilters &
  Pick<BufferQuery, 'limit' | 'offset'>;

/** @public */
export interface GcaLicenseManagerApi {
  getStatus(): Promise<MeStatus>;
  /** Steps 1-4 of the wizard, then the directory check (step 5). */
  createRequest(body: DirectoryCheckBody): Promise<RequestResult>;
  submit(requestId: number): Promise<RequestResult>;
  escalate(requestId: number, body: EscalateBody): Promise<RequestResult>;
  withdraw(requestId: number): Promise<RequestResult>;
  leaveQueue(): Promise<RequestResult>;
  renew(body: RenewBody): Promise<RequestResult>;
  /** Which administration views to offer to the signed-in user. */
  getCapabilities(): Promise<AdminCapabilities>;
  /** A page of the authorised eligibility codes. */
  listCodes(page: { limit: number; offset: number }): Promise<AllowedCodesPage>;
  /** One or several codes as typed; one invalid code rejects them all. */
  addCodes(body: {
    codes: string;
    description: string;
  }): Promise<AddCodesResult>;
  removeCodes(codes: string[]): Promise<RemoveCodesResult>;
  /** Where the CSV file of the codes is, for a download with the user's credentials. */
  codesExportUrl(): Promise<string>;
  /** A page of the escalated requests waiting for a decision. */
  listApprovals(query: ApprovalsListQuery): Promise<ApprovalsPage>;
  /** Where the CSV file of the waiting requests is, with the filters and the order of the list. */
  approvalsExportUrl(filters: ApprovalsExportFilters): Promise<string>;
  getApproval(id: number): Promise<ApprovalDetail>;
  approveRequest(id: number, body: ApproveBody): Promise<ApprovalResult>;
  rejectRequest(id: number, body: RejectBody): Promise<ApprovalDetail>;
  /** A page of the waiting list, in serving order. */
  listWaiting(query: QueueListQuery): Promise<WaitingPage>;
  /** One entry of the waiting list as it is recorded now, open or not. */
  getWaiting(id: number): Promise<EntryState>;
  /** Removes a waiting request; its user reads the reason. */
  removeWaiting(id: number, body: CloseBody): Promise<CloseResult>;
  /** Where the CSV file of the waiting list is, for a download with the user's credentials. */
  waitingExportUrl(filters: QueueExportFilters): Promise<string>;
  /** A page of the delayed requests, then of the abandoned ones. */
  listDelayed(query: BufferListQuery): Promise<DelayedPage>;
  /** One delayed request as it is recorded now, open or not. */
  getDelayed(id: number): Promise<EntryState>;
  /** Retries one delayed request now. */
  retryDelayed(id: number): Promise<RetryResult>;
  /** Abandons a delayed request; its user reads the reason. */
  abandonDelayed(id: number, body: CloseBody): Promise<CloseResult>;
  delayedExportUrl(filters: BufferExportFilters): Promise<string>;
}

/** @public */
export const gcaLicenseManagerApiRef = createApiRef<GcaLicenseManagerApi>({
  id: 'plugin.gca-license-manager.api',
});

/** An error of the backend, with the code shown to the user. @public */
export class GcaApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status?: number,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'GcaApiError';
  }
}

/** The query string of what is set. */
function search(query: object): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query))
    if (value !== undefined) params.set(key, String(value));
  return params.size === 0 ? '' : `?${params}`;
}

/** @public */
export class GcaLicenseManagerClient implements GcaLicenseManagerApi {
  constructor(
    private readonly deps: {
      discoveryApi: Pick<DiscoveryApi, 'getBaseUrl'>;
      fetchApi: FetchApi;
    },
  ) {}

  getStatus(): Promise<MeStatus> {
    return this.call('/v1/me/status');
  }

  createRequest(body: DirectoryCheckBody): Promise<RequestResult> {
    return this.post('/v1/me/requests', body);
  }

  submit(requestId: number): Promise<RequestResult> {
    return this.call(`/v1/me/requests/${requestId}/submit`, {
      method: 'POST',
    });
  }

  escalate(requestId: number, body: EscalateBody): Promise<RequestResult> {
    return this.post(`/v1/me/requests/${requestId}/escalate`, body);
  }

  withdraw(requestId: number): Promise<RequestResult> {
    return this.call(`/v1/me/requests/${requestId}/withdraw`, {
      method: 'POST',
    });
  }

  leaveQueue(): Promise<RequestResult> {
    return this.call('/v1/me/queue', { method: 'DELETE' });
  }

  renew(body: RenewBody): Promise<RequestResult> {
    return this.post('/v1/me/renew', body);
  }

  getCapabilities(): Promise<AdminCapabilities> {
    return this.call('/v1/admin/capabilities');
  }

  listCodes(page: {
    limit: number;
    offset: number;
  }): Promise<AllowedCodesPage> {
    return this.call(
      `/v1/admin/allowlist?limit=${page.limit}&offset=${page.offset}`,
    );
  }

  addCodes(body: {
    codes: string;
    description: string;
  }): Promise<AddCodesResult> {
    return this.post('/v1/admin/allowlist', body);
  }

  removeCodes(codes: string[]): Promise<RemoveCodesResult> {
    return this.post('/v1/admin/allowlist/remove', { codes });
  }

  listApprovals(query: ApprovalsListQuery): Promise<ApprovalsPage> {
    if (query.search) return this.post('/v1/admin/approvals/search', query);
    return this.call(`/v1/admin/approvals${search(query)}`);
  }

  getApproval(id: number): Promise<ApprovalDetail> {
    return this.call(`/v1/admin/approvals/${id}`);
  }

  approveRequest(id: number, body: ApproveBody): Promise<ApprovalResult> {
    return this.post(`/v1/admin/approvals/${id}/approve`, body);
  }

  rejectRequest(id: number, body: RejectBody): Promise<ApprovalDetail> {
    return this.post(`/v1/admin/approvals/${id}/reject`, body);
  }

  listWaiting(query: QueueListQuery): Promise<WaitingPage> {
    return this.call(`/v1/admin/queue${search(query)}`);
  }

  getWaiting(id: number): Promise<EntryState> {
    return this.call(`/v1/admin/queue/${id}`);
  }

  getDelayed(id: number): Promise<EntryState> {
    return this.call(`/v1/admin/buffer/${id}`);
  }

  removeWaiting(id: number, body: CloseBody): Promise<CloseResult> {
    return this.post(`/v1/admin/queue/${id}/remove`, body);
  }

  async codesExportUrl(): Promise<string> {
    return `${await this.baseUrl()}/v1/admin/allowlist.csv`;
  }

  async approvalsExportUrl(filters: ApprovalsExportFilters): Promise<string> {
    return `${await this.baseUrl()}/v1/admin/approvals.csv${search(filters)}`;
  }

  async waitingExportUrl(filters: QueueExportFilters): Promise<string> {
    return `${await this.baseUrl()}/v1/admin/queue.csv${search(filters)}`;
  }

  listDelayed(query: BufferListQuery): Promise<DelayedPage> {
    return this.call(`/v1/admin/buffer${search(query)}`);
  }

  retryDelayed(id: number): Promise<RetryResult> {
    return this.call(`/v1/admin/buffer/${id}/retry`, { method: 'POST' });
  }

  abandonDelayed(id: number, body: CloseBody): Promise<CloseResult> {
    return this.post(`/v1/admin/buffer/${id}/abandon`, body);
  }

  async delayedExportUrl(filters: BufferExportFilters): Promise<string> {
    return `${await this.baseUrl()}/v1/admin/buffer.csv${search(filters)}`;
  }

  private baseUrl() {
    return this.deps.discoveryApi.getBaseUrl(GCA_LICENSE_MANAGER_PLUGIN_ID);
  }

  private post<T>(path: string, body: unknown): Promise<T> {
    return this.call(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  private async call<T>(path: string, init?: RequestInit): Promise<T> {
    const base = await this.baseUrl();
    let res: Response;
    try {
      res = await this.deps.fetchApi.fetch(`${base}${path}`, init);
    } catch (e) {
      throw new GcaApiError(
        'NETWORK',
        e instanceof Error ? e.message : String(e),
      );
    }
    if (res.ok) {
      try {
        return (await res.json()) as T;
      } catch (e) {
        throw new GcaApiError(
          'INVALID_ANSWER',
          e instanceof Error ? e.message : String(e),
          res.status,
        );
      }
    }
    let code = `HTTP_${res.status}`;
    let message = res.statusText || code;
    let details: Record<string, unknown> | undefined;
    try {
      const body = await res.json();
      if (typeof body?.error?.code === 'string') code = body.error.code;
      if (typeof body?.error?.message === 'string')
        message = body.error.message;
      details = body?.error?.details;
    } catch {
      // Not the JSON envelope: the HTTP status is the code.
    }
    throw new GcaApiError(code, message, res.status, details);
  }
}
