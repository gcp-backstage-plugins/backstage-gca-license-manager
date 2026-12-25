// The guard every administration route shares: an allow decision for a signed-in user, nothing else.
import {
  mockCredentials,
  mockErrorHandler,
  mockServices,
} from '@backstage/backend-test-utils';
import { AuthorizeResult } from '@backstage/plugin-permission-common';
import express from 'express';
import request from 'supertest';
import { createAdminRouter } from './adminRouter';

function app(result: AuthorizeResult) {
  const list = jest.fn(async () => ({ items: [] }));
  const router = createAdminRouter({
    allowlist: { list } as any,
    waiting: {} as any,
    delayed: {} as any,
    approvals: {} as any,
    httpAuth: mockServices.httpAuth(),
    permissions: mockServices.permissions.mock({
      authorize: jest.fn(async reqs => reqs.map(() => ({ result } as any))),
    }),
    // Resolves whoever asks, so that only the guard itself can refuse.
    identity: { resolve: async () => ({ email: 'jane@example.com' }) } as any,
    codeLabel: 'Eligibility code',
    shadowMode: false,
    rejectionEmail: true,
    closeEmail: true,
    durations: [],
  });
  return { a: express().use(router).use(mockErrorHandler()), list };
}

const get = (a: express.Express, authorization: string) =>
  request(a).get('/v1/admin/allowlist').set('authorization', authorization);

describe('the guard of the administration routes', () => {
  it('lets a user with an allow decision through', async () => {
    const { a, list } = app(AuthorizeResult.ALLOW);
    expect((await get(a, mockCredentials.user.header())).status).toBe(200);
    expect(list).toHaveBeenCalled();
  });

  it.each([AuthorizeResult.DENY, AuthorizeResult.CONDITIONAL])(
    'refuses a user with the decision %s',
    async result => {
      const { a, list } = app(result);
      expect((await get(a, mockCredentials.user.header())).status).toBe(403);
      expect(list).not.toHaveBeenCalled();
    },
  );

  it('refuses a service, whatever the decision', async () => {
    const { a, list } = app(AuthorizeResult.ALLOW);
    expect((await get(a, mockCredentials.service.header())).status).toBe(403);
    expect(list).not.toHaveBeenCalled();
  });
});
