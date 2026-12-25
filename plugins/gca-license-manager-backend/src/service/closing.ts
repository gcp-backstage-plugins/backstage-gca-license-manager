/**
 * Closes a request that waits, in the waiting list or the recovery buffer, unless Google already licenses its user:
 * the license is then recorded, so that nobody is left with a license the database does not know. The rule of an
 * administrator's removal or abandon (issues #98, #99), of a person who leaves the list (issue #143) and of a
 * directory refusal (issue #145).
 *
 * The access groups are not given with that record to a person the directory does not confirm: one it does not know,
 * refuses, or cannot be asked about (docs/DECISIONS.md › admin-close.access-withheld).
 *
 * The request is claimed first, as a job claims it. What Google answered holds for the order it was asked about only:
 * both the closing and the record check, under the pool lock, that it is still current, else Google is asked again.
 * The closing also checks that the claim is still this one: it lasts `CLAIM_TTL_MS`.
 */
import type { LoggerService } from '@backstage/backend-plugin-api';
import type { GcaCredentialsProvider } from '@gcp-backstage/backstage-plugin-gca-license-manager-node';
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
  WithheldBecause,
} from './fulfilment';
import type { RequestService } from './requests';
import type { MembershipLister } from './credentials';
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
  requests: Pick<RequestService, 'accessAnswer'>;
  credentials: Pick<GcaCredentialsProvider, 'id' | 'listPrincipals'>;
  logger: LoggerService;
  now?: () => Date;
}

export interface Closing {
  requestId: number;
  /** The status the request waits in; `PENDING_ADMIN`: approved, not processed yet. */
  status: 'QUEUED' | 'BUFFERED' | 'PENDING_ADMIN';
  email: string;
  /** Who waits for the answer, for the call to Google. */
  api: 'ADMIN' | 'UX' | 'JOB';
  /** Written with the record of a license Google already gave, with whether the access was withheld. */
  audit: Parameters<AuditLog['append']>[0];
  /** What is said when shadow mode can record nothing. */
  shadowRefusal: string;
  /** The request cannot be claimed: says why. */
  busy: () => Promise<never>;
  /** Closes the request, in the transaction that holds the pool lock. */
  close: (trx: Knex.Transaction, at: Date) => Promise<void>;
}

export interface Withheld {
  why: WithheldBecause;
  /** Whether the person is in the access groups already, `partial`: in some only; `unmanaged`: none is managed. */
  held: 'yes' | 'partial' | 'no' | 'unknown' | 'unmanaged';
}

export type ClosingResult =
  | { kind: 'closed' }
  /** `withheld`: the directory does not confirm the person, who was not given the access. */
  | { kind: 'recorded'; result: FulfilResult; withheld?: Withheld }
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
    // Google's license says nothing of who the person is today.
    const answer = await deps.requests.accessAnswer(closing.requestId);
    const withheld =
      answer === 'confirmed'
        ? undefined
        : { why: answer, held: await holds(deps, closing.email) };
    const result = await deps.fulfilment.submit(closing.requestId, {
      from: [closing.status],
      knownLicensed: order,
      held: claimedUntil,
      withholdAccess: withheld?.why,
      recordAudit: {
        ...closing.audit,
        details: {
          ...(closing.audit.details as Record<string, unknown>),
          ...(withheld
            ? {
                accessWithheld: true,
                directory: withheld.why,
                accessAlreadyHeld: withheld.held,
              }
            : {}),
        },
      },
    });
    return { kind: 'recorded', result, withheld };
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

async function holds(
  deps: ClosingDeps,
  email: string,
): Promise<Withheld['held']> {
  if (deps.credentials.id === 'none') return 'unmanaged';
  try {
    const provider = deps.credentials as ClosingDeps['credentials'] &
      Partial<MembershipLister>;
    if (provider.listMemberships) {
      const { principals, partial } = await provider.listMemberships();
      if (partial.has(email)) return 'partial';
      return principals.some(p => p.email === email) ? 'yes' : 'no';
    }
    const principals = await provider.listPrincipals();
    return principals.some(p => p.email === email) ? 'yes' : 'no';
  } catch (e) {
    deps.logger.warn(`access groups not read: ${logged(e)}`);
    return 'unknown';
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
