/**
 * What every REST router of the plugin shares (SUITE.md §5): a bounded JSON body, payloads checked with Zod and the
 * gcp-core error envelope `{ error: { code, message, details? } }`.
 */
import {
  GcpCoreError,
  toErrorBody,
} from '@gcp-backstage/backstage-plugin-gcp-core-common';
import { json, NextFunction, Request, Response } from 'express';
import type { z } from 'zod';

/** Largest JSON body accepted, as in the other plugins of the suite. */
const BODY_LIMIT = '64kb';

/**
 * The errors of `express.json()` (their `type`: README of the body-parser package, section Errors) as
 * the suite's envelope; any other client error of the parser keeps its status.
 */
function bodyError(
  error: unknown,
  _req: Request,
  res: Response,
  next: NextFunction,
) {
  const { type, status } = (error ?? {}) as { type?: string; status?: number };
  if (!status || status >= 500) {
    next(error);
    return;
  }
  let [reason, message] = ['malformed-body', 'the body is not valid JSON'];
  if (type === 'entity.too.large')
    [reason, message] = ['body-too-large', 'the body is too large'];
  else if (status === 415)
    [reason, message] = [
      'unsupported-encoding',
      'the body charset or encoding is not supported',
    ];
  res
    .status(status)
    .json(
      toErrorBody(new GcpCoreError('INVALID_REQUEST', message, { reason })),
    );
}

/** Backstage's root HTTP router parses no body: each plugin parses its own. */
export const jsonBody = [json({ limit: BODY_LIMIT }), bodyError];

export function parse<T extends z.ZodType>(
  schema: T,
  body: unknown,
): z.output<T> {
  const r = schema.safeParse(body ?? {});
  if (r.success) return r.data;
  const issue = r.error.issues[0];
  const path =
    issue.code === 'unrecognized_keys' ? issue.keys.slice(0, 1) : issue.path;
  throw new GcpCoreError('INVALID_REQUEST', issue.message, {
    field: path.map(String).join('.') || undefined,
  });
}

export function requestId(raw: string): number {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0)
    throw new GcpCoreError('INVALID_REQUEST', 'invalid request id', {
      field: 'id',
    });
  return id;
}

export function fail(res: Response, error: GcpCoreError) {
  res.status(error.status).json(toErrorBody(error));
}

export const handle =
  (fn: (req: Request<any>, res: Response) => Promise<unknown>) =>
  async (req: Request<any>, res: Response) => {
    try {
      res.json(await fn(req, res));
    } catch (e) {
      if (!(e instanceof GcpCoreError)) throw e;
      fail(res, e);
    }
  };
