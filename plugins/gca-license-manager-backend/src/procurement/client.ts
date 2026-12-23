/**
 * Client of the Cloud Commerce Consumer Procurement API v1 (ADR 0002): orders, license pool, assign / unassign,
 * licensed users. REST reference: https://cloud.google.com/marketplace/docs/reference/consumerprocurement/rest
 *
 * Credentials come from the caller (`getAccessToken`, ADC / Workload Identity through gcp-core): no key file, no new
 * dependency. Writes (assign / unassign) go through the shadow boundary of the caller, never directly.
 */
import type { ProcurementOrder } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';

export const PROCUREMENT_BASE_URL =
  'https://cloudcommerceconsumerprocurement.googleapis.com/v1';

/** Who waits for the call (telemetry `origin`, SUITE.md §5). */
export type CallOrigin = 'UX' | 'JOB' | 'ADMIN';

export type CallOutcome =
  | 'OK'
  | 'NOT_FOUND'
  | 'HTTP_4XX'
  | 'HTTP_429'
  | 'HTTP_5XX'
  | 'TIMEOUT'
  | 'NETWORK';

export interface ProcurementCall {
  target: 'GOOGLE_PROCUREMENT';
  operation: string;
  origin: CallOrigin;
  durationMs: number;
  outcome: CallOutcome;
}

export interface LicensePool {
  name: string;
  /** `licenseAssignmentProtocol.manualAssignmentType` is set. */
  manual: boolean;
  available: number;
  total: number;
}

export interface LicensedUser {
  email: string;
  assignTime: Date | null;
  /** Updated by Google within 24 hours, may lag (enumerateLicensedUsers reference). */
  recentUsageTime: Date | null;
}

/** An error of a call: `retryable` sends the request to the recovery buffer, else it fails. */
export class ProcurementError extends Error {
  constructor(
    readonly operation: string,
    readonly outcome: Exclude<CallOutcome, 'OK'>,
    readonly status?: number,
  ) {
    super(
      `Consumer Procurement ${operation}: ${outcome}${
        status ? ` (HTTP ${status})` : ''
      }`,
    );
    this.name = 'ProcurementError';
  }

  get retryable(): boolean {
    return (
      this.outcome === 'TIMEOUT' ||
      this.outcome === 'NETWORK' ||
      this.outcome === 'HTTP_429' ||
      this.outcome === 'HTTP_5XX'
    );
  }
}

/** No access token could be had: nothing was asked of Google, and it concerns no person (issue #101). */
export class AccessTokenError extends Error {
  constructor(cause: unknown) {
    super(
      `no Google access token: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    );
    this.name = 'AccessTokenError';
  }
}

/** What the plugin needs from the API; implemented by the live client and the simulator. */
export interface ProcurementClient {
  listOrders(origin: CallOrigin): Promise<ProcurementOrder[]>;
  getLicensePool(order: string, origin: CallOrigin): Promise<LicensePool>;
  assign(order: string, emails: string[], origin: CallOrigin): Promise<void>;
  unassign(order: string, emails: string[], origin: CallOrigin): Promise<void>;
  enumerateLicensedUsers(
    order: string,
    origin: CallOrigin,
  ): Promise<LicensedUser[]>;
}

export interface LiveProcurementClientOptions {
  billingAccountId: string;
  /** Sent as `X-Goog-User-Project` (https://cloud.google.com/apis/docs/system-parameters). */
  quotaProject?: string;
  getAccessToken: () => Promise<string>;
  timeoutMs?: number;
  fetch?: typeof fetch;
  onCall?: (call: ProcurementCall) => void;
}

const PAGE_SIZE = 200; // orders.list maximum

function classify(
  status: number,
): Exclude<CallOutcome, 'OK' | 'TIMEOUT' | 'NETWORK'> {
  if (status === 404) return 'NOT_FOUND';
  if (status === 429) return 'HTTP_429';
  if (status >= 500) return 'HTTP_5XX';
  return 'HTTP_4XX';
}

const date = (s: unknown) =>
  typeof s === 'string' && s !== '' ? new Date(s) : null;

export class LiveProcurementClient implements ProcurementClient {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: LiveProcurementClientOptions) {
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  private async call<T>(
    operation: string,
    origin: CallOrigin,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const started = Date.now();
    const report = (outcome: CallOutcome) =>
      this.options.onCall?.({
        target: 'GOOGLE_PROCUREMENT',
        operation,
        origin,
        durationMs: Date.now() - started,
        outcome,
      });
    let token: string;
    try {
      token = await this.options.getAccessToken();
    } catch (e) {
      throw new AccessTokenError(e);
    }
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      accept: 'application/json',
    };
    if (this.options.quotaProject)
      headers['x-goog-user-project'] = this.options.quotaProject;
    if (body !== undefined) headers['content-type'] = 'application/json';
    let res: Response;
    try {
      res = await this.fetchImpl(`${PROCUREMENT_BASE_URL}/${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      const outcome =
        (e as Error)?.name === 'TimeoutError' ||
        (e as Error)?.name === 'AbortError'
          ? 'TIMEOUT'
          : 'NETWORK';
      report(outcome);
      throw new ProcurementError(operation, outcome);
    }
    if (!res.ok) {
      const outcome = classify(res.status);
      report(outcome);
      throw new ProcurementError(operation, outcome, res.status);
    }
    report('OK');
    const text = await res.text();
    return (text ? JSON.parse(text) : {}) as T;
  }

  async listOrders(origin: CallOrigin): Promise<ProcurementOrder[]> {
    const out: ProcurementOrder[] = [];
    let token: string | undefined;
    do {
      const query = new URLSearchParams({ pageSize: String(PAGE_SIZE) });
      if (token) query.set('pageToken', token);
      const page = await this.call<{
        orders?: ProcurementOrder[];
        nextPageToken?: string;
      }>(
        'orders.list',
        origin,
        `billingAccounts/${encodeURIComponent(
          this.options.billingAccountId,
        )}/orders?${query}`,
      );
      out.push(...(page.orders ?? []));
      token = page.nextPageToken || undefined;
    } while (token);
    return out;
  }

  async getLicensePool(
    order: string,
    origin: CallOrigin,
  ): Promise<LicensePool> {
    const p = await this.call<{
      name?: string;
      licenseAssignmentProtocol?: {
        manualAssignmentType?: object;
        autoAssignmentType?: object;
      };
      availableLicenseCount?: number;
      totalLicenseCount?: number;
    }>('orders.getLicensePool', origin, `${order}/licensePool`);
    return {
      name: p.name ?? `${order}/licensePool`,
      manual: p.licenseAssignmentProtocol?.manualAssignmentType !== undefined,
      available: Number(p.availableLicenseCount ?? 0),
      total: Number(p.totalLicenseCount ?? 0),
    };
  }

  async assign(
    order: string,
    emails: string[],
    origin: CallOrigin,
  ): Promise<void> {
    await this.call(
      'licensePool.assign',
      origin,
      `${order}/licensePool:assign`,
      { usernames: emails },
    );
  }

  async unassign(
    order: string,
    emails: string[],
    origin: CallOrigin,
  ): Promise<void> {
    await this.call(
      'licensePool.unassign',
      origin,
      `${order}/licensePool:unassign`,
      { usernames: emails },
    );
  }

  async enumerateLicensedUsers(
    order: string,
    origin: CallOrigin,
  ): Promise<LicensedUser[]> {
    const out: LicensedUser[] = [];
    let token: string | undefined;
    do {
      const query = new URLSearchParams();
      if (token) query.set('pageToken', token);
      const qs = query.toString();
      const page = await this.call<{
        licensedUsers?: Array<{
          username?: string;
          assignTime?: string;
          recentUsageTime?: string;
        }>;
        nextPageToken?: string;
      }>(
        'licensePool.enumerateLicensedUsers',
        origin,
        `${order}/licensePool:enumerateLicensedUsers${qs ? `?${qs}` : ''}`,
      );
      for (const u of page.licensedUsers ?? []) {
        if (!u.username) continue;
        out.push({
          email: u.username.toLowerCase(),
          assignTime: date(u.assignTime),
          recentUsageTime: date(u.recentUsageTime),
        });
      }
      token = page.nextPageToken || undefined;
    } while (token);
    return out;
  }
}
