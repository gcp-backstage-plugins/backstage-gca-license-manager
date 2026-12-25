/**
 * Closes a request that waits, in the waiting list or the recovery buffer, unless Google already licenses its user:
 * the license is then recorded, so that nobody is left with a license the database does not know. The rule of an
 * administrator's removal or abandon (issues #98, #99) and of a person who leaves the list (issue #143).
 *
 * The request is claimed first, as a job claims it. What Google answered holds for the order it was asked about only:
 * both the closing and the record check, under the pool lock, that it is still current, else Google is asked again.
 * The closing also checks that the claim is still this one: it lasts `CLAIM_TTL_MS`.
 */
import type { LoggerService } from '@backstage/backend-plugin-api';
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { AuditLog } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import type { Knex } from 'knex';
import {
  CLAIM_TTL_MS,
  FulfilmentService,
  FulfilResult,
  OrderChangedError,
  RequestClaimError,
  UnknownDurationError,
} from './fulfilment';
import { logged } from './logged';
import { inPool, PoolLockTimeoutError } from './pool';

/** How often Google is asked again after an order switch. */
const ASKS = 3;

const conflict = (message: string) => new GcpCoreError('CONFLICT', message);
const lost = () =>
  conflict(
    'this request changed while Google was asked: nothing was changed, look at it again',
  );
const locked = () =>
  new GcpCoreError(
    'LOCKED',
    'Many requests are being processed: nothing was changed, try again in a minute.',
  );

export interface ClosingDeps {
  knex: Knex;
  shadowMode: boolean;
  fulfilment: Pick<FulfilmentService, 'submit' | 'licensedNow'>;
  logger: LoggerService;
  now?: () => Date;
}

export interface Closing {
  requestId: number;
  /** The status the request waits in. */
  status: 'QUEUED' | 'BUFFERED';
  email: string;
  /** Who waits for the answer, for the call to Google. */
  api: 'ADMIN' | 'UX';
  /** Written with the record of a license Google already gave. */
  audit: Parameters<AuditLog['append']>[0];
  /** What is said when shadow mode can record nothing. */
  shadowRefusal: string;
  /** The request cannot be claimed: says why. */
  busy: () => Promise<never>;
  /** Closes the request, in the transaction that holds the pool lock. */
  close: (trx: Knex.Transaction, at: Date) => Promise<void>;
}

export type ClosingResult =
  | { kind: 'closed' }
  | { kind: 'recorded'; result: FulfilResult }
  /** Google gave the license and it is not recorded: the request is kept. */
  | { kind: 'unrecorded'; why: string };

export async function closeUnlessLicensed(
  deps: ClosingDeps,
  closing: Closing,
): Promise<ClosingResult> {
  const { knex } = deps;
  const { requestId, status } = closing;
  const now = deps.now ?? (() => new Date());

  const claimedUntil = new Date(now().getTime() + CLAIM_TTL_MS);
  const claimed = await knex('license_requests')
    .where({ id: requestId, status })
    .where(q =>
      q.whereNull('processing_until').orWhere('processing_until', '<', now()),
    )
    .update({ processing_until: claimedUntil });
  if (!claimed) return closing.busy();

  try {
    for (let i = 0; i < ASKS; i++) {
      const asked = await ask(deps, closing);
      if (asked.licensed) {
        if (deps.shadowMode) throw conflict(closing.shadowRefusal);
        const outcome = await record(deps, closing, asked.order!, claimedUntil);
        if (outcome) return outcome;
      } else if (await close(deps, closing, asked.order, claimedUntil)) {
        return { kind: 'closed' };
      }
    }
    throw conflict(
      'the license order kept changing: nothing was changed, try again in a moment',
    );
  } finally {
    await knex('license_requests')
      .where({ id: requestId, processing_until: claimedUntil })
      .update({ processing_until: null });
  }
}

async function ask(deps: ClosingDeps, closing: Closing) {
  try {
    return await deps.fulfilment.licensedNow(closing.email, closing.api);
  } catch (e) {
    deps.logger.warn(`licensed users not read: ${logged(e)}`);
    throw new GcpCoreError(
      'UPSTREAM_UNAVAILABLE',
      'Google cannot say whether it already gave this license: nothing was changed, try again later',
    );
  }
}

/** `undefined`: another order is current, to be asked. */
async function record(
  deps: ClosingDeps,
  closing: Closing,
  order: string,
  claimedUntil: Date,
): Promise<ClosingResult | undefined> {
  try {
    const result = await deps.fulfilment.submit(closing.requestId, {
      from: [closing.status],
      knownLicensed: order,
      held: claimedUntil,
      recordAudit: closing.audit,
    });
    return { kind: 'recorded', result };
  } catch (e) {
    if (e instanceof OrderChangedError) return undefined;
    if (e instanceof RequestClaimError) throw lost();
    if (e instanceof PoolLockTimeoutError) throw locked();
    deps.logger.error(
      `request ${
        closing.requestId
      }: a license found at Google was not recorded: ${logged(e)}`,
    );
    return {
      kind: 'unrecorded',
      why:
        e instanceof UnknownDurationError
          ? `the duration asked, ${e.duration}, is not offered anymore (policy.durations)`
          : 'the record failed',
    };
  }
}

/** False when another order is current, to be asked. */
async function close(
  deps: ClosingDeps,
  closing: Closing,
  order: string | undefined,
  claimedUntil: Date,
): Promise<boolean> {
  const at = (deps.now ?? (() => new Date()))();
  return inPool(deps.knex, async trx => {
    const current = await trx('subscriptions')
      .where({ is_current: true })
      .first('id');
    if (current?.id !== order) return false;
    const held = await trx('license_requests')
      .where({
        id: closing.requestId,
        status: closing.status,
        processing_until: claimedUntil,
      })
      .forUpdate()
      .first('id');
    if (!held) throw lost();
    await closing.close(trx, at);
    return true;
  }).catch(e => {
    if (e instanceof PoolLockTimeoutError) throw locked();
    throw e;
  });
}
