/**
 * Administration REST endpoints (spec §9.2 `/v1/admin/*`). Every route is declared behind `requires(permission)`:
 * a signed-in user, the permission of that route, then the user's lowercased e-mail as the audit actor, all before
 * the body is read. Errors use the suite's envelope; lists are paged with `limit` (default 50) and `offset` and
 * answer `{ items, total, limit, offset }`; an unknown or out-of-range parameter is refused. One route needs no
 * permission: `/v1/admin/capabilities` answers a signed-in user which of them they hold.
 */
import type {
  HttpAuthService,
  PermissionsService,
} from '@backstage/backend-plugin-api';
import {
  AuthorizeResult,
  BasicPermission,
} from '@backstage/plugin-permission-common';
import {
  addCodesBodySchema,
  AdminCapabilities,
  allowlistExportSchema,
  allowlistQuerySchema,
  approvalsExportSchema,
  approvalsQuerySchema,
  approvalsSearchSchema,
  approveBodySchema,
  bufferExportSchema,
  bufferQuerySchema,
  closeBodySchema,
  gcaLicenseManagerPermissions,
  gcaPermissions,
  queueExportSchema,
  queueQuerySchema,
  rejectBodySchema,
  removeCodesBodySchema,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { UserIdentityResolver } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import type { NextFunction, Request, Response } from 'express';
import Router from 'express-promise-router';
import type { AllowlistService } from './allowlist';
import type { ApprovalsService } from './approvals';
import type { DelayedService } from './delayed';
import { fail, handle, jsonBody, parse, requestId } from './http';
import type { WaitingService } from './waiting';

/** A CSV file as the answer, its errors in the envelope as for the others. */
const csv =
  (name: string, build: (req: Request, actor: string) => Promise<string>) =>
  async (req: Request, res: Response) => {
    try {
      const body = await build(req, res.locals.actor);
      res.attachment(name).type('text/csv; charset=utf-8').send(body);
    } catch (e) {
      if (!(e instanceof GcpCoreError)) throw e;
      fail(res, e);
    }
  };

/** Every permission but the user's own ones (`gca.license.self.*`). */
const ADMIN_PERMISSIONS = gcaLicenseManagerPermissions.filter(
  p => !p.name.startsWith('gca.license.'),
);

export function createAdminRouter(opts: {
  allowlist: AllowlistService;
  approvals: ApprovalsService;
  waiting: WaitingService;
  delayed: DelayedService;
  httpAuth: HttpAuthService;
  permissions: PermissionsService;
  identity: UserIdentityResolver;
  codeLabel: string;
  shadowMode: boolean;
  rejectionEmail: boolean;
  closeEmail: boolean;
  durations: AdminCapabilities['durations'];
}) {
  const router = Router();

  const requires =
    (permission: BasicPermission) =>
    async (req: Request<any>, res: Response, next: NextFunction) => {
      const credentials = await opts.httpAuth.credentials(req, {
        allow: ['user'],
      });
      const [decision] = await opts.permissions.authorize([{ permission }], {
        credentials,
      });
      try {
        if (decision.result !== AuthorizeResult.ALLOW)
          throw new GcpCoreError('FORBIDDEN', `${permission.name} required`);
        const { email } = await opts.identity.resolve(credentials);
        res.locals.actor = email.trim().toLowerCase();
      } catch (e) {
        if (!(e instanceof GcpCoreError)) throw e;
        fail(res, e);
        return;
      }
      next();
    };

  router.get(
    '/v1/admin/capabilities',
    handle(async (req): Promise<AdminCapabilities> => {
      const credentials = await opts.httpAuth.credentials(req, {
        allow: ['user'],
      });
      const decisions = await opts.permissions.authorize(
        ADMIN_PERMISSIONS.map(permission => ({ permission })),
        { credentials },
      );
      const permissions = ADMIN_PERMISSIONS.filter(
        (_, i) => decisions[i].result === AuthorizeResult.ALLOW,
      ).map(p => p.name);
      return {
        permissions,
        codeLabel: opts.codeLabel,
        shadowMode: permissions.length > 0 && opts.shadowMode,
        rejectionEmail: permissions.length > 0 && opts.rejectionEmail,
        closeEmail: permissions.length > 0 && opts.closeEmail,
        durations: permissions.length > 0 ? opts.durations : [],
      };
    }),
  );

  const allowlist = requires(gcaPermissions.allowlistManage);
  router.get(
    '/v1/admin/allowlist',
    allowlist,
    handle(req => opts.allowlist.list(parse(allowlistQuerySchema, req.query))),
  );
  router.get(
    '/v1/admin/allowlist.csv',
    allowlist,
    csv('gca-approved-codes.csv', (req, actor) =>
      opts.allowlist.csv(actor, parse(allowlistExportSchema, req.query)),
    ),
  );
  router.post(
    '/v1/admin/allowlist',
    allowlist,
    ...jsonBody,
    handle((req, res) =>
      opts.allowlist.add(res.locals.actor, parse(addCodesBodySchema, req.body)),
    ),
  );
  // The codes travel in the body, as to the add route, several per call.
  router.post(
    '/v1/admin/allowlist/remove',
    allowlist,
    ...jsonBody,
    handle((req, res) =>
      opts.allowlist.remove(
        res.locals.actor,
        parse(removeCodesBodySchema, req.body),
      ),
    ),
  );
  const approvals = requires(gcaPermissions.approvalsManage);
  router.get(
    '/v1/admin/approvals',
    approvals,
    handle((req, res) =>
      opts.approvals.list(
        res.locals.actor,
        parse(approvalsQuerySchema, req.query),
      ),
    ),
  );
  router.post(
    '/v1/admin/approvals/search',
    approvals,
    ...jsonBody,
    handle((req, res) =>
      opts.approvals.list(
        res.locals.actor,
        parse(approvalsSearchSchema, req.body),
      ),
    ),
  );
  router.get(
    '/v1/admin/approvals.csv',
    approvals,
    csv('gca-escalated-requests.csv', (req, actor) =>
      opts.approvals.csv(actor, parse(approvalsExportSchema, req.query)),
    ),
  );
  router.get(
    '/v1/admin/approvals/:id',
    approvals,
    handle((req, res) =>
      opts.approvals.detail(res.locals.actor, requestId(req.params.id)),
    ),
  );
  router.post(
    '/v1/admin/approvals/:id/approve',
    approvals,
    ...jsonBody,
    handle((req, res) =>
      opts.approvals.approve(
        res.locals.actor,
        requestId(req.params.id),
        parse(approveBodySchema, req.body),
      ),
    ),
  );
  router.post(
    '/v1/admin/approvals/:id/reject',
    approvals,
    ...jsonBody,
    handle((req, res) =>
      opts.approvals.reject(
        res.locals.actor,
        requestId(req.params.id),
        parse(rejectBodySchema, req.body),
      ),
    ),
  );
  const queue = requires(gcaPermissions.queueManage);
  router.get(
    '/v1/admin/queue',
    queue,
    handle((req, res) =>
      opts.waiting.list(res.locals.actor, parse(queueQuerySchema, req.query)),
    ),
  );
  router.get(
    '/v1/admin/queue.csv',
    queue,
    csv('gca-waiting-list.csv', (req, actor) =>
      opts.waiting.csv(actor, parse(queueExportSchema, req.query)),
    ),
  );
  router.get(
    '/v1/admin/queue/:id',
    queue,
    handle(req => opts.waiting.state(requestId(req.params.id))),
  );
  router.post(
    '/v1/admin/queue/:id/remove',
    queue,
    ...jsonBody,
    handle((req, res) =>
      opts.waiting.remove(
        res.locals.actor,
        requestId(req.params.id),
        parse(closeBodySchema, req.body),
      ),
    ),
  );
  router.get(
    '/v1/admin/buffer',
    queue,
    handle((req, res) =>
      opts.delayed.list(res.locals.actor, parse(bufferQuerySchema, req.query)),
    ),
  );
  router.get(
    '/v1/admin/buffer.csv',
    queue,
    csv('gca-delayed-requests.csv', (req, actor) =>
      opts.delayed.csv(actor, parse(bufferExportSchema, req.query)),
    ),
  );
  router.get(
    '/v1/admin/buffer/:id',
    queue,
    handle(req => opts.delayed.state(requestId(req.params.id))),
  );
  router.post(
    '/v1/admin/buffer/:id/retry',
    queue,
    handle((req, res) =>
      opts.delayed.retry(res.locals.actor, requestId(req.params.id)),
    ),
  );
  router.post(
    '/v1/admin/buffer/:id/abandon',
    queue,
    ...jsonBody,
    handle((req, res) =>
      opts.delayed.abandon(
        res.locals.actor,
        requestId(req.params.id),
        parse(closeBodySchema, req.body),
      ),
    ),
  );
  return router;
}
