import {
  mockCredentials,
  mockErrorHandler,
  mockServices,
} from '@backstage/backend-test-utils';
import { AuthorizeResult } from '@backstage/plugin-permission-common';
import { createUserIdentityResolver } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import express from 'express';
import request from 'supertest';
import { createJobsRouter } from './router';
import type { JobRunner } from './runner';

/**
 * Issue #48: the production resolver (gcp-core `createUserIdentityResolver`, wired in plugin.ts) over a mocked
 * user-info service and catalog, so the test meets what the route meets: without `spec.profile.email` it rejects
 * with UNAUTHENTICATED, it never answers an identity without an e-mail.
 */
function identity(email: string | undefined, catalogDown = false) {
  const users = () => {
    if (catalogDown) throw new Error('catalog unavailable');
    return [
      {
        apiVersion: 'backstage.io/v1alpha1',
        kind: 'User',
        metadata: { name: 'jane', namespace: 'default' },
        spec: email === undefined ? {} : { profile: { email } },
      },
    ];
  };
  return createUserIdentityResolver({
    userInfo: mockServices.userInfo({
      userEntityRef: 'user:default/jane',
      ownershipEntityRefs: ['user:default/jane'],
    }),
    catalog: {
      getEntitiesByRefs: async () => ({ items: users() }),
      // The resolver also lists the users to refuse an address that several of them carry.
      getEntities: async () => ({ items: users() }),
    },
    auth: mockServices.auth(),
  });
}

function app(
  result: AuthorizeResult.ALLOW | AuthorizeResult.DENY,
  caller: { email?: string; catalogDown?: boolean } = {
    email: 'Jane.Doe@Example.com',
  },
) {
  const runner = {
    has: (n: string) => n === 'purge',
    run: jest.fn(async (job: string) => ({
      job,
      runId: 4,
      status: 'OK',
      summary: { expired: 0 },
    })),
  };
  const permissions = mockServices.permissions.mock({
    authorize: jest.fn(async reqs => reqs.map(() => ({ result }))),
  });
  const router = createJobsRouter({
    runner: runner as unknown as JobRunner,
    httpAuth: mockServices.httpAuth({
      defaultCredentials: mockCredentials.user('user:default/jane'),
    }),
    permissions,
    identity: identity(caller.email, caller.catalogDown),
  });
  const a = express().use(express.json()).use(router).use(mockErrorHandler());
  return { a, runner, permissions };
}

describe('POST /v1/admin/jobs/:name/run', () => {
  it('runs the job now for a super admin and returns the run', async () => {
    const { a, runner, permissions } = app(AuthorizeResult.ALLOW);
    const res = await request(a).post('/v1/admin/jobs/purge/run');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      job: 'purge',
      runId: 4,
      status: 'OK',
      summary: { expired: 0 },
    });
    // Review LOT-002 (smaller observation): the actor is the lowercased e-mail, as everywhere (SUITE.md §5).
    expect(runner.run).toHaveBeenCalledWith('purge', {
      trigger: 'MANUAL',
      actor: 'jane.doe@example.com',
    });
    expect(permissions.authorize).toHaveBeenCalledWith(
      [
        {
          permission: expect.objectContaining({
            name: 'gca.superadmin.jobs.trigger',
          }),
        },
      ],
      expect.anything(),
    );
  });

  it('records the entity ref when the catalog gives the caller no e-mail', async () => {
    const { a, runner } = app(AuthorizeResult.ALLOW, {});
    expect((await request(a).post('/v1/admin/jobs/purge/run')).status).toBe(
      200,
    );
    expect(runner.run).toHaveBeenCalledWith('purge', {
      trigger: 'MANUAL',
      actor: 'user:default/jane',
    });
  });

  it('does not run the job when the catalog cannot be read', async () => {
    const { a, runner } = app(AuthorizeResult.ALLOW, {
      email: 'jane.doe@example.com',
      catalogDown: true,
    });
    expect((await request(a).post('/v1/admin/jobs/purge/run')).status).toBe(
      500,
    );
    expect(runner.run).not.toHaveBeenCalled();
  });

  it('refuses a caller without gca.superadmin.jobs.trigger', async () => {
    const { a, runner } = app(AuthorizeResult.DENY);
    const res = await request(a).post('/v1/admin/jobs/purge/run');
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
    expect(runner.run).not.toHaveBeenCalled();
  });

  it('answers 404 for an unknown job', async () => {
    const { a } = app(AuthorizeResult.ALLOW);
    const res = await request(a).post('/v1/admin/jobs/nope/run');
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  });

  it('answers 409 when the job is already running', async () => {
    const { a, runner } = app(AuthorizeResult.ALLOW);
    runner.run.mockResolvedValueOnce({
      job: 'purge',
      runId: 5,
      status: 'SKIPPED_LOCKED',
    } as never);
    const res = await request(a).post('/v1/admin/jobs/purge/run');
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ status: 'SKIPPED_LOCKED', runId: 5 });
  });
});
