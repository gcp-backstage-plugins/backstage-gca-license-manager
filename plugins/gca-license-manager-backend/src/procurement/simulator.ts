/** Every order of the simulator is named with this prefix. */
export const SIMULATED_ORDER_PREFIX = 'simulated-gca-';

/**
 * Deterministic in-memory Consumer Procurement simulator (`gcaLicenseManager.gcp.mode: simulated`, spec §11.2).
 * Markers on the local part of the e-mail: `.slow` makes an assignment time out (recovery buffer); `.idle` never
 * reports usage (idle reclaim). Never calls Google.
 */
import type { ProcurementOrder } from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import {
  CallOrigin,
  LicensedUser,
  LicensePool,
  ProcurementClient,
  ProcurementError,
} from './client';

const YEAR_MS = 365 * 24 * 60 * 60 * 1000;

interface SimOrder {
  order: ProcurementOrder;
  seats: number;
  users: Map<string, Date>;
}

const local = (email: string) => email.split('@')[0];

export class SimulatedProcurement implements ProcurementClient {
  private readonly orders = new Map<string, SimOrder>();
  private readonly now: () => Date;
  private counter = 0;

  constructor(
    private readonly options: {
      billingAccountId: string;
      seats: number;
      now?: () => Date;
    },
  ) {
    this.now = options.now ?? (() => new Date());
    this.renew({
      seats: options.seats,
      start: new Date(this.now().getTime() - 30 * 24 * 60 * 60 * 1000),
    });
  }

  /** Adds a newer order (a renewal) and returns its name. */
  renew(opts: { seats: number; start: Date }): string {
    this.counter++;
    const name = `billingAccounts/${this.options.billingAccountId}/orders/${SIMULATED_ORDER_PREFIX}${this.counter}`;
    this.orders.set(name, {
      seats: opts.seats,
      users: new Map(),
      order: {
        name,
        displayName: `Gemini Code Assist (simulated ${this.counter})`,
        createTime: opts.start.toISOString(),
        lineItems: [
          {
            lineItemInfo: {
              offer: 'services/simulated-gca/standardOffers/simulated',
              subscription: {
                startTime: opts.start.toISOString(),
                endTime: new Date(opts.start.getTime() + YEAR_MS).toISOString(),
                autoRenewalEnabled: true,
              },
            },
          },
        ],
      },
    });
    return name;
  }

  /** Changes the pool size of an order (a pool reading 0 keeps the last known seats in the history). */
  setSeats(order: string, seats: number): void {
    this.get(order, 'setSeats').seats = seats;
  }

  /** Cancels every line item of an order, as Google reports a cancelled order. */
  cancel(order: string): void {
    const o = this.get(order, 'cancel').order;
    o.cancelledLineItems = [
      ...(o.cancelledLineItems ?? []),
      ...(o.lineItems ?? []),
    ];
    o.lineItems = [];
  }

  private get(order: string, operation: string): SimOrder {
    const o = this.orders.get(order);
    if (!o) throw new ProcurementError(operation, 'NOT_FOUND', 404);
    return o;
  }

  async listOrders(_origin: CallOrigin): Promise<ProcurementOrder[]> {
    return [...this.orders.values()].map(o => structuredClone(o.order));
  }

  async getLicensePool(
    order: string,
    _origin: CallOrigin,
  ): Promise<LicensePool> {
    const o = this.get(order, 'orders.getLicensePool');
    return {
      name: `${order}/licensePool`,
      manual: true,
      total: o.seats,
      available: o.seats - o.users.size,
    };
  }

  async assign(
    order: string,
    emails: string[],
    _origin: CallOrigin,
  ): Promise<void> {
    const o = this.get(order, 'licensePool.assign');
    const fresh = emails.map(e => e.toLowerCase()).filter(e => !o.users.has(e));
    if (fresh.some(e => local(e).endsWith('.slow')))
      throw new ProcurementError('licensePool.assign', 'TIMEOUT');
    if (o.users.size + fresh.length > o.seats)
      throw new ProcurementError('licensePool.assign', 'HTTP_4XX', 400);
    for (const e of fresh) o.users.set(e, this.now());
  }

  async unassign(
    order: string,
    emails: string[],
    _origin: CallOrigin,
  ): Promise<void> {
    const o = this.get(order, 'licensePool.unassign');
    for (const e of emails) o.users.delete(e.toLowerCase());
  }

  async enumerateLicensedUsers(
    order: string,
    _origin: CallOrigin,
  ): Promise<LicensedUser[]> {
    const o = this.get(order, 'licensePool.enumerateLicensedUsers');
    return [...o.users.entries()]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([email, assignTime]) => ({
        email,
        assignTime,
        recentUsageTime: local(email).endsWith('.idle') ? null : this.now(),
      }));
  }
}
