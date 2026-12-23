/** Payloads of the administration REST API `/api/gca-license-manager/v1/admin/*` (spec §9.2). */
import { z } from 'zod';
import { cleanFreeText } from './schemas';

/** Most codes one call adds. */
export const CODES_PER_CALL = 200;
/** Longest eligibility code accepted in the allowlist. */
export const CODE_MAX_LENGTH = 128;
export const CODE_DESCRIPTION_MAX = 200;

const count = (max: number) =>
  z
    .string()
    .regex(/^\d{1,9}$/, 'not a whole number')
    .transform(Number)
    .pipe(z.number().max(max));

/** `limit` (50 by default) and `offset` of every administration list; anything else is refused. */
export const pageQueryShape = (maxLimit: number) => ({
  limit: count(maxLimit).pipe(z.number().min(1)).default(50),
  offset: count(999_999_999).default(0),
});

/** `GET /v1/admin/allowlist`. */
export const allowlistQuerySchema = z.strictObject(pageQueryShape(1000));

/**
 * `POST /v1/admin/allowlist`: one or several codes separated by commas, semicolons or white space
 * (oracle: internal/service/admin.go:694-699), with one description.
 */
export const addCodesBodySchema = z.object({
  codes: z.string(),
  description: z
    .string()
    .transform(cleanFreeText)
    .pipe(z.string().max(CODE_DESCRIPTION_MAX))
    .default(''),
});
export type AddCodesBody = z.infer<typeof addCodesBodySchema>;

/** What became of each code of a call, in the stored (lower-case) form. */
export interface AddCodesResult {
  added: string[];
  /** Already in the list: left as they were. */
  existing: string[];
}

export interface AllowedCode {
  code: string;
  description: string;
  addedBy: string;
  addedAt: string;
  /** Active licenses whose holder's code this is. */
  activeLicenses: number;
  /** Waiting and delayed requests checked with this code. */
  waitingRequests: number;
  /** Seeded by the simulator and not counted by this setup: add it again to make it count. */
  ignored: boolean;
}

/** `GET /v1/admin/allowlist?limit&offset`. */
export interface AllowedCodesPage {
  items: AllowedCode[];
  total: number;
  limit: number;
  offset: number;
  /** The plugin is live and no code of the list counts: nobody is approved automatically. */
  noUsableCode: boolean;
}

/** `POST /v1/admin/allowlist/remove`: the codes to remove, compared without case. */
export const removeCodesBodySchema = z.object({
  codes: z.array(z.string()).min(1).max(CODES_PER_CALL),
});
export type RemoveCodesBody = z.infer<typeof removeCodesBodySchema>;

export interface RemovedCode {
  code: string;
  /** Active licenses whose holder's code this is. */
  activeLicenses: number;
  /** Waiting and delayed requests checked with this code. */
  waitingRequests: number;
}

/**
 * What became of each code of a removal. Removing a code revokes nothing: the directory re-check flags the holders,
 * and a waiting or delayed request is served as checked, unless no real directory had answered its check.
 */
export interface RemoveCodesResult {
  removed: RemovedCode[];
  notFound: string[];
}

/**
 * `GET /v1/admin/capabilities`: what the signed-in user may administer, so that the interface offers only that. It
 * grants nothing: every route checks its own permission.
 */
export interface AdminCapabilities {
  /** Names of the administration permissions the user holds; empty for everybody else. */
  permissions: string[];
  /** What the policy calls the eligibility code (`policy.eligibility.codeLabel`). */
  codeLabel: string;
  /** Told to administrators only, as on `GET /v1/me/status`: `false` for the others. */
  shadowMode: boolean;
}
