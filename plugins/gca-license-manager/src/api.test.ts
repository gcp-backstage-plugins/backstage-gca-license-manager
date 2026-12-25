import { GcaApiError, GcaLicenseManagerClient } from './api';

function client(response: () => Promise<Response>) {
  const fetch = jest.fn(async (_url: string, _init?: RequestInit) =>
    response(),
  );
  const c = new GcaLicenseManagerClient({
    discoveryApi: {
      getBaseUrl: async (id: string) => `http://backstage.test/api/${id}`,
    },
    fetchApi: { fetch } as any,
  });
  return { c, fetch };
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

describe('GcaLicenseManagerClient', () => {
  it('reads the status of the signed-in user', async () => {
    const { c, fetch } = client(async () => json(200, { state: 'ACTIVE' }));
    expect(await c.getStatus()).toEqual({ state: 'ACTIVE' });
    expect(fetch).toHaveBeenCalledWith(
      'http://backstage.test/api/gca-license-manager/v1/me/status',
      undefined,
    );
  });

  it('sends each action to its route, with a JSON body when it has one', async () => {
    const { c, fetch } = client(async () =>
      json(200, { requestId: 4, outcome: 'ABANDONED', message: '' }),
    );
    await c.withdraw(4);
    await c.leaveQueue();
    await c.renew({ duration: '3M' });
    expect(fetch.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      [
        'http://backstage.test/api/gca-license-manager/v1/me/requests/4/withdraw',
        'POST',
      ],
      ['http://backstage.test/api/gca-license-manager/v1/me/queue', 'DELETE'],
      ['http://backstage.test/api/gca-license-manager/v1/me/renew', 'POST'],
    ]);
    expect(fetch.mock.calls[2][1]).toMatchObject({
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ duration: '3M' }),
    });
  });

  it('sends the request steps to their routes', async () => {
    const { c, fetch } = client(async () =>
      json(200, { requestId: 4, outcome: 'DRAFT', message: '' }),
    );
    await c.createRequest({ trainingAck: true, duration: '1M', answers: {} });
    await c.submit(4);
    await c.escalate(4, {
      orgUnit: 'Platform',
      project: 'Billing',
      reason: 'I maintain it.',
    });
    expect(fetch.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      ['http://backstage.test/api/gca-license-manager/v1/me/requests', 'POST'],
      [
        'http://backstage.test/api/gca-license-manager/v1/me/requests/4/submit',
        'POST',
      ],
      [
        'http://backstage.test/api/gca-license-manager/v1/me/requests/4/escalate',
        'POST',
      ],
    ]);
    expect(fetch.mock.calls[0][1]?.body).toBe(
      JSON.stringify({ trainingAck: true, duration: '1M', answers: {} }),
    );
  });

  it('surfaces the error code of the envelope, or the HTTP status', async () => {
    const { c } = client(async () =>
      json(409, { error: { code: 'CONFLICT', message: 'Already open' } }),
    );
    await expect(c.getStatus()).rejects.toEqual(
      new GcaApiError('CONFLICT', 'Already open', 409),
    );
    const bare = client(async () => new Response('oops', { status: 502 }));
    await expect(bare.c.getStatus()).rejects.toMatchObject({
      code: 'HTTP_502',
      status: 502,
    });
  });

  it('reports a network failure as NETWORK', async () => {
    const { c } = client(async () => {
      throw new TypeError('Failed to fetch');
    });
    await expect(c.getStatus()).rejects.toMatchObject({ code: 'NETWORK' });
  });

  // Issue #90: the administration routes.
  it('sends the administration calls to their routes', async () => {
    const { c, fetch } = client(async () => json(200, {}));
    await c.getCapabilities();
    await c.listCodes({ limit: 25, offset: 50 });
    await c.addCodes({ codes: 'a1 b2', description: 'Team' });
    await c.removeCodes(['a1']);
    const base = 'http://backstage.test/api/gca-license-manager/v1/admin';
    expect(fetch.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      [`${base}/capabilities`, undefined],
      [`${base}/allowlist?limit=25&offset=50`, undefined],
      [`${base}/allowlist`, 'POST'],
      [`${base}/allowlist/remove`, 'POST'],
    ]);
    expect(fetch.mock.calls[2][1]?.body).toBe(
      JSON.stringify({ codes: 'a1 b2', description: 'Team' }),
    );
    expect(fetch.mock.calls[3][1]?.body).toBe(
      JSON.stringify({ codes: ['a1'] }),
    );
  });

  // Issue #93: the filters of the list, without the search by e-mail, so that no address is in a URL.
  it('sends the approval calls to their routes', async () => {
    const { c, fetch } = client(async () => json(200, {}));
    await c.listApprovals({ limit: 20, offset: 0 });
    await c.listApprovals({
      limit: 20,
      offset: 20,
      site: 'Site 1 & 2',
      accountType: 'external',
      from: undefined,
    });
    await c.getApproval(7);
    await c.approveRequest(7, { duration: '3M', acknowledgeExternal: true });
    await c.rejectRequest(7, { reason: 'no' });
    const base =
      'http://backstage.test/api/gca-license-manager/v1/admin/approvals';
    expect(fetch.mock.calls.map(([url, init]) => [url, init?.method])).toEqual([
      [`${base}?limit=20&offset=0`, undefined],
      [
        `${base}?limit=20&offset=20&site=Site+1+%26+2&accountType=external`,
        undefined,
      ],
      [`${base}/7`, undefined],
      [`${base}/7/approve`, 'POST'],
      [`${base}/7/reject`, 'POST'],
    ]);
    expect(fetch.mock.calls[3][1]?.body).toBe(
      JSON.stringify({ duration: '3M', acknowledgeExternal: true }),
    );
    expect(fetch.mock.calls[4][1]?.body).toBe(JSON.stringify({ reason: 'no' }));
  });

  // Issue #138: an address searched for is in the body of a POST, never in an address.
  it('sends a search by e-mail in the body, never in the address', async () => {
    const { c, fetch } = client(async () => json(200, {}));
    await c.listApprovals({
      limit: 20,
      offset: 0,
      site: 'Lyon',
      search: 'john.doe@example.com',
    });
    const [[url, init]] = fetch.mock.calls;
    expect(url).toBe(
      'http://backstage.test/api/gca-license-manager/v1/admin/approvals/search',
    );
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({
      limit: 20,
      offset: 0,
      site: 'Lyon',
      search: 'john.doe@example.com',
    });
  });

  it('gives the addresses of the CSV exports, filters included (#96, #97)', async () => {
    const { c } = client(async () => json(200, {}));
    const base = 'http://backstage.test/api/gca-license-manager/v1/admin';
    expect(await c.codesExportUrl()).toBe(`${base}/allowlist.csv`);
    expect(await c.approvalsExportUrl({})).toBe(`${base}/approvals.csv`);
    expect(await c.approvalsExportUrl({ site: 'Lyon', sort: 'email' })).toBe(
      `${base}/approvals.csv?site=Lyon&sort=email`,
    );
  });

  it('keeps the details of an error, which name the codes refused', async () => {
    const details = { field: 'codes', invalid: ['x!'] };
    const { c } = client(async () =>
      json(400, {
        error: {
          code: 'INVALID_REQUEST',
          message: 'invalid code(s): x!',
          details,
        },
      }),
    );
    await expect(
      c.addCodes({ codes: 'x!', description: '' }),
    ).rejects.toMatchObject({ code: 'INVALID_REQUEST', details });
  });

  // A proxy, a captive portal or a cut connection: whatever the status, it is not an answer of the backend.
  it.each([
    [
      'a page',
      async () => new Response('<html>Sign in</html>', { status: 200 }),
    ],
    [
      'a cut answer',
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new TypeError('terminated'));
            },
          }),
        ),
    ],
  ])('gives a code to %s that answers a success', async (_, response) => {
    const { c } = client(response);
    await expect(c.approveRequest(7, { duration: '1M' })).rejects.toMatchObject(
      { name: 'GcaApiError', code: 'INVALID_ANSWER', status: 200 },
    );
  });
});
