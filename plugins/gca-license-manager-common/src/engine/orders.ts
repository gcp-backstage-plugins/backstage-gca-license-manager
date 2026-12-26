/**
 * Gemini Code Assist orders: flattening of a Consumer Procurement order, runtime detection from offer / product,
 * subscription state, last known seats and the choice of the current subscription (fork-lessons-brief §2, ADR 0002,
 * ADR 0004 §4-5).
 *
 * Behavioural oracle (ADR 0003) at 1cb8855: internal/gcp/procurement.go:93-141, internal/gcp/licensing.go:23-47,
 * internal/service/subscription.go:31-143.
 */

/** The fields this engine reads from a REST `Order` (consumerprocurement v1, verified 2026-12-06, ADR 0002). */
export interface ProcurementOrder {
  name: string;
  displayName?: string;
  createTime?: string;
  lineItems?: ProcurementLineItem[];
  cancelledLineItems?: ProcurementLineItem[];
}

export interface ProcurementLineItem {
  lineItemInfo?: {
    /** `services/{service}/standardOffers/{offer}` or `billingAccounts/{ba}/offers/{offer}`. */
    offer?: string;
    subscription?: {
      startTime?: string;
      endTime?: string;
      autoRenewalEnabled?: boolean;
    };
  };
}

export interface Order {
  name: string;
  displayName: string;
  /** Offer of the dated line item, else the first offer. */
  offer: string;
  /** Offers of every line item, cancelled ones included, without duplicates. */
  offers: string[];
  start: Date | null;
  end: Date | null;
  autoRenew: boolean;
  /** Every line item is cancelled. */
  cancelled: boolean;
  createTime: Date | null;
}

/**
 * The window is taken from the first non-cancelled line item that carries one; a fully cancelled order keeps the
 * offers and window of its cancelled line items, so it stays recognised and dated in the history.
 */
export function flattenOrder(raw: ProcurementOrder): Order {
  const lineItems = raw.lineItems ?? [];
  const out: Order = {
    name: raw.name,
    displayName: raw.displayName ?? '',
    offer: '',
    offers: [],
    start: null,
    end: null,
    autoRenew: false,
    cancelled: lineItems.length === 0,
    createTime: raw.createTime ? new Date(raw.createTime) : null,
  };
  let dated = false;
  const read = (items: ProcurementLineItem[], datable: boolean) => {
    for (const li of items) {
      const info = li.lineItemInfo;
      if (!info) continue;
      if (info.offer && !out.offers.includes(info.offer))
        out.offers.push(info.offer);
      const sub = info.subscription;
      if (!sub || dated || !datable) continue;
      dated = true;
      if (info.offer) out.offer = info.offer;
      if (sub.startTime) out.start = new Date(sub.startTime);
      if (sub.endTime) out.end = new Date(sub.endTime);
      out.autoRenew = sub.autoRenewalEnabled === true;
    }
  };
  read(lineItems, true);
  read(raw.cancelledLineItems ?? [], out.cancelled);
  if (out.offer === '' && out.offers.length > 0) out.offer = out.offers[0];
  return out;
}

/** Whether the order's subscription covers `t`: [start, end), never once cancelled. */
export function isOrderActiveAt(order: Order, t: Date): boolean {
  if (order.cancelled) return false;
  if (order.start && t.getTime() < order.start.getTime()) return false;
  if (order.end && t.getTime() >= order.end.getTime()) return false;
  return true;
}

/** `gcaLicenseManager.gcp` detection settings (templates/app-config.example.yaml). */
export interface OrderDetection {
  /** Service part of `services/{service}/standardOffers/{offer}`; empty = use the pattern. */
  offerServices: string[];
  /** Case-insensitive regular expression on the offers and display name; empty matches nothing. */
  orderMatchPattern?: string;
  /** Last segment of `billingAccounts/{ba}/orders/{order}`; when set, only these orders, without detection. */
  orderIds: string[];
}

const STANDARD_OFFER = /^services\/([^/]+)\/standardOffers\//;

export function isGcaOrder(order: Order, detection: OrderDetection): boolean {
  if (detection.orderIds.length > 0) {
    const id = order.name.split('/').pop() ?? '';
    return detection.orderIds.includes(id);
  }
  if (detection.offerServices.length > 0) {
    return order.offers.some(offer => {
      const service = STANDARD_OFFER.exec(offer)?.[1];
      return service !== undefined && detection.offerServices.includes(service);
    });
  }
  if (!detection.orderMatchPattern) return false;
  // operator-configured pattern
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp
  return new RegExp(detection.orderMatchPattern, 'i').test(
    `${order.offers.join(' ')} ${order.displayName}`,
  );
}

export type SubscriptionState = 'ACTIVE' | 'INACTIVE' | 'CANCELLED';

/** ACTIVE when the window covers `now` and the pool has seats; CANCELLED when every line item is cancelled. */
export function subscriptionState(
  order: Order,
  pool: { total: number } | null,
  now: Date,
): SubscriptionState {
  if (order.cancelled) return 'CANCELLED';
  return isOrderActiveAt(order, now) && pool !== null && pool.total > 0
    ? 'ACTIVE'
    : 'INACTIVE';
}

/** The seat count shown in the history: the pool total while active, else the last one known. */
export function lastKnownSeats(
  previous: number | null,
  state: SubscriptionState,
  pool: { total: number } | null,
): number | null {
  return state === 'ACTIVE' && pool !== null && pool.total > 0
    ? pool.total
    : previous;
}

export interface SubscriptionCandidate {
  id: string;
  start: Date | null;
  seatsTotal: number;
  state: SubscriptionState;
}

/**
 * The best active candidate (latest start, then largest pool) replaces the current subscription when there is none,
 * when it is not active, or when the candidate started later. Without any active candidate the current one is kept
 * and flagged NO_ACTIVE_SUBSCRIPTION.
 */
export function pickSubscription(
  candidates: readonly SubscriptionCandidate[],
  current: SubscriptionCandidate | null,
): { switchTo?: string; noActiveSubscription: boolean } {
  const active = candidates
    .filter(c => c.state === 'ACTIVE')
    .sort((a, b) => {
      if (a.start && b.start && a.start.getTime() !== b.start.getTime())
        return b.start.getTime() - a.start.getTime();
      return b.seatsTotal - a.seatsTotal;
    });
  const best = active[0];
  const newer = (a: SubscriptionCandidate, b: SubscriptionCandidate) =>
    a.id !== b.id &&
    a.start !== null &&
    (b.start === null || a.start.getTime() > b.start.getTime());
  if (
    current === null ||
    current.state !== 'ACTIVE' ||
    (best && newer(best, current))
  ) {
    if (best) return { switchTo: best.id, noActiveSubscription: false };
    return { noActiveSubscription: current !== null };
  }
  return { noActiveSubscription: false };
}
