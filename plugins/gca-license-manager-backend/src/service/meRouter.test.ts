import {
  mockCredentials,
  mockErrorHandler,
  mockServices,
} from '@backstage/backend-test-utils';
import { AuthorizeResult } from '@backstage/plugin-permission-common';
import { GcpCoreError } from '@gcp-backstage/backstage-plugin-gcp-core-common';
import express from 'express';
import request from 'supertest';
import { createMeRouter } from './meRouter';

function app(
  allowed: (name: string) => boolean = () => true,
  email = 'Jane.Doe@Example.com',
) {
  const service = {
    status: jest.fn(async (e: string, o: { isAdmin: boolean }) => ({
      email: e,
      isAdmin: o.isAdmin,
    })),
    directoryCheck: jest.fn(async () => ({ requestId: 1, outcome: 'DRAFT' })),
    escalate: jest.fn(async () => ({ requestId: 1, outcome: 'PENDING_ADMIN' })),
    withdraw: jest.fn(async () => ({ requestId: 1, outcome: 'ABANDONED' })),
    submit: jest.fn(async () => ({ requestId: 1, outcome: 'ASSIGNED' })),
    renew: jest.fn(async () => ({ requestId: 1, outcome: 'RENEWED' })),
    leaveQueue: jest.fn(async () => ({ requestId: 1, outcome: 'LEFT_QUEUE' })),
  };
  const permissions = mockServices.permissions.mock({
    authorize: jest.fn(async reqs =>
      reqs.map((r: any) => ({
        result: allowed(r.permission.name)
          ? AuthorizeResult.ALLOW
          : AuthorizeResult.DENY,
      })),
    ),
  });
  const router = createMeRouter({
    service: service as any,
    httpAuth: mockServices.httpAuth({
      defaultCredentials: mockCredentials.user('user:default/jane'),
    }),
    permissions,
    identity: {
      resolve: async () => ({
        email,
        userEntityRef: 'user:default/jane',
        ownershipEntityRefs: [],
        groupEmails: [],
        userGroups: [],
      }),
    },
  });
  const a = express().use(router).use(mockErrorHandler());
  return { a, service };
}

const validEscalation = {
  orgUnit: 'Unit A',
  project: 'Project B',
  reason: 'I need it for a migration project',
};

describe('/v1/me/* router', () => {
  it('status uses the lowercased e-mail and tells whether the caller is an administrator', async () => {
    const { a, service } = app(n => n !== 'gca.admin.approvals.manage');
    const res = await request(a).get('/v1/me/status');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ email: 'jane.doe@example.com', isAdmin: false });
    expect(service.status).toHaveBeenCalledWith('jane.doe@example.com', {
      isAdmin: false,
    });
  });

  it.each([
    ['get', '/v1/me/status', 'gca.license.self.read'],
    ['post', '/v1/me/requests', 'gca.license.self.request'],
    ['post', '/v1/me/requests/1/escalate', 'gca.license.self.request'],
    ['post', '/v1/me/requests/1/withdraw', 'gca.license.self.request'],
    ['post', '/v1/me/requests/1/submit', 'gca.license.self.request'],
    ['post', '/v1/me/renew', 'gca.license.self.request'],
    ['delete', '/v1/me/queue', 'gca.license.self.request'],
  ] as const)('%s %s answers 403 without %s', async (method, path, perm) => {
    const { a, service } = app(n => n !== perm);
    const res = await request(a)[method](path).send(validEscalation);
    expect(res.status).toBe(403);
    expect(res.body.error).toMatchObject({ code: 'FORBIDDEN' });
    for (const fn of Object.values(service)) expect(fn).not.toHaveBeenCalled();
  });

  it('refuses a user without an e-mail', async () => {
    const { a } = app(() => true, '');
    const res = await request(a).get('/v1/me/status');
    expect(res.status).toBe(403);
  });

  it('escalation without a reason is INVALID_REQUEST naming the field', async () => {
    const { a, service } = app();
    const res = await request(a)
      .post('/v1/me/requests/1/escalate')
      .send({ ...validEscalation, reason: '  ' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({
      code: 'INVALID_REQUEST',
      details: { field: 'reason' },
    });
    expect(service.escalate).not.toHaveBeenCalled();
  });

  it('passes the parsed escalation and the numeric id', async () => {
    const { a, service } = app();
    const res = await request(a)
      .post('/v1/me/requests/12/escalate')
      .send(validEscalation);
    expect(res.status).toBe(200);
    expect(service.escalate).toHaveBeenCalledWith(
      'jane.doe@example.com',
      12,
      expect.objectContaining(validEscalation),
    );
  });

  it('refuses a non-numeric request id', async () => {
    const { a } = app();
    const res = await request(a).post('/v1/me/requests/abc/submit');
    expect(res.status).toBe(400);
  });

  it('maps a service conflict to 409 with its details', async () => {
    const { a, service } = app();
    service.directoryCheck.mockRejectedValueOnce(
      new GcpCoreError('CONFLICT', 'A request is already in progress.', {
        requestId: 3,
      }),
    );
    const res = await request(a)
      .post('/v1/me/requests')
      .send({ duration: '1M' });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject({
      code: 'CONFLICT',
      details: { requestId: 3 },
    });
  });

  it('routes each action to the service', async () => {
    const { a, service } = app();
    await request(a).post('/v1/me/requests/1/withdraw').expect(200);
    await request(a).post('/v1/me/requests/1/submit').expect(200);
    await request(a).post('/v1/me/renew').send({ duration: '3M' }).expect(200);
    await request(a).delete('/v1/me/queue').expect(200);
    expect(service.withdraw).toHaveBeenCalledWith('jane.doe@example.com', 1);
    expect(service.renew).toHaveBeenCalledWith('jane.doe@example.com', {
      duration: '3M',
    });
    expect(service.leaveQueue).toHaveBeenCalledTimes(1);
  });
});
