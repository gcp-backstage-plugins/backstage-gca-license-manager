/**
 * End-user REST endpoints (spec §9.2 `/v1/me/*`, issue #17). Identity: the lowercased e-mail of the signed-in user
 * (SUITE.md §5, resolved by gcp-core's `UserIdentityResolver` from `coreServices.userInfo` and the catalog). Every
 * route checks `gca.license.self.read` (reads) or `gca.license.self.request` (writes); errors use the gcp-core
 * envelope `{ error: { code, message, details? } }`.
 */
import type {
  BackstageCredentials,
  BackstageUserPrincipal,
  HttpAuthService,
  PermissionsService,
} from '@backstage/backend-plugin-api';
import {
  AuthorizeResult,
  BasicPermission,
} from '@backstage/plugin-permission-common';
import {
  directoryCheckBodySchema,
  escalateBodySchema,
  gcaPermissions,
  renewBodySchema,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import {
  GcpCoreError,
  toErrorBody,
} from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { UserIdentityResolver } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { json, NextFunction, Request, Response } from 'express';
import Router from 'express-promise-router';
import type { z } from 'zod';
import type { RequestService } from './requests';

type Service = Pick<
  RequestService,
  | 'status'
  | 'directoryCheck'
  | 'escalate'
  | 'withdraw'
  | 'submit'
  | 'renew'
  | 'leaveQueue'
>;

function parse<T extends z.ZodType>(schema: T, body: unknown): z.output<T> {
  const r = schema.safeParse(body ?? {});
  if (r.success) return r.data;
  const issue = r.error.issues[0];
  throw new GcpCoreError('INVALID_REQUEST', issue.message, {
    field: issue.path.map(String).join('.') || undefined,
  });
}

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

function requestId(raw: string): number {
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0)
    throw new GcpCoreError('INVALID_REQUEST', 'invalid request id', {
      field: 'id',
    });
  return id;
}

export function createMeRouter(opts: {
  service: Service;
  httpAuth: HttpAuthService;
  permissions: PermissionsService;
  identity: UserIdentityResolver;
}) {
  const router = Router();
  // Backstage's root HTTP router parses no body: each plugin parses its own.
  router.use(json({ limit: BODY_LIMIT }), bodyError);

  async function caller(
    req: Request,
    permission: BasicPermission,
  ): Promise<{
    email: string;
    credentials: BackstageCredentials<BackstageUserPrincipal>;
  }> {
    const credentials = await opts.httpAuth.credentials(req, {
      allow: ['user'],
    });
    const [decision] = await opts.permissions.authorize([{ permission }], {
      credentials,
    });
    if (decision.result !== AuthorizeResult.ALLOW)
      throw new GcpCoreError('FORBIDDEN', `${permission.name} required`);
    const { email } = await opts.identity.resolve(credentials);
    if (!email)
      throw new GcpCoreError(
        'FORBIDDEN',
        'the signed-in user has no e-mail in the catalog',
      );
    return { email: email.trim().toLowerCase(), credentials };
  }

  const handle =
    (fn: (req: Request<any>, res: Response) => Promise<unknown>) =>
    async (req: Request<any>, res: Response) => {
      try {
        res.json(await fn(req, res));
      } catch (e) {
        if (!(e instanceof GcpCoreError)) throw e;
        res.status(e.status).json(toErrorBody(e));
      }
    };

  router.get(
    '/v1/me/status',
    handle(async req => {
      const { email, credentials } = await caller(req, gcaPermissions.selfRead);
      const [admin] = await opts.permissions.authorize(
        [{ permission: gcaPermissions.approvalsManage }],
        { credentials },
      );
      return opts.service.status(email, {
        isAdmin: admin.result === AuthorizeResult.ALLOW,
      });
    }),
  );
  router.post(
    '/v1/me/requests',
    handle(async req => {
      const { email } = await caller(req, gcaPermissions.selfRequest);
      return opts.service.directoryCheck(
        email,
        parse(directoryCheckBodySchema, req.body),
      );
    }),
  );
  router.post(
    '/v1/me/requests/:id/escalate',
    handle(async req => {
      const { email } = await caller(req, gcaPermissions.selfRequest);
      return opts.service.escalate(
        email,
        requestId(req.params.id),
        parse(escalateBodySchema, req.body),
      );
    }),
  );
  router.post(
    '/v1/me/requests/:id/withdraw',
    handle(async req => {
      const { email } = await caller(req, gcaPermissions.selfRequest);
      return opts.service.withdraw(email, requestId(req.params.id));
    }),
  );
  router.post(
    '/v1/me/requests/:id/submit',
    handle(async req => {
      const { email } = await caller(req, gcaPermissions.selfRequest);
      return opts.service.submit(email, requestId(req.params.id));
    }),
  );
  router.post(
    '/v1/me/renew',
    handle(async req => {
      const { email } = await caller(req, gcaPermissions.selfRequest);
      return opts.service.renew(email, parse(renewBodySchema, req.body));
    }),
  );
  router.delete(
    '/v1/me/queue',
    handle(async req => {
      const { email } = await caller(req, gcaPermissions.selfRequest);
      return opts.service.leaveQueue(email);
    }),
  );
  return router;
}
