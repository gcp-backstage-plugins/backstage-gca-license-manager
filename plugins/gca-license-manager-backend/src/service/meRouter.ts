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
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import type { UserIdentityResolver } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import type { Request } from 'express';
import Router from 'express-promise-router';
import { handle, jsonBody, parse } from './http';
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
  router.use(jsonBody);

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
