/**
 * The Google side of the `google-workspace` directory: the two Admin SDK Directory API reads gcp-core makes
 * (https://developers.google.com/workspace/admin/directory/reference/rest/v1/users) and its Application Default
 * Credentials token. `jest.restoreAllMocks` removes it.
 */
import { dirname } from 'node:path';

const API = 'https://admin.googleapis.com/admin/directory/v1/users';

export interface WorkspaceUser {
  id: string;
  primaryEmail: string;
  suspended: boolean;
  customSchemas?: Record<string, Record<string, string>>;
}

/**
 * Answers the directory URLs on the global `fetch`, and hands the others to the fake already there (call it after
 * `fakeGoogle`). `state.status` is answered to every directory request, when set.
 */
export async function fakeWorkspace() {
  const state = {
    users: [] as WorkspaceUser[],
    deleted: [] as WorkspaceUser[],
    status: 0,
    scopes: [] as string[],
  };
  // The token step stops at the auth library: jest cannot run the request it would send (a dynamic import).
  const googleAuth = require(require.resolve('google-auth-library', {
    paths: [
      dirname(require.resolve('@gcp-backstage/backstage-plugin-gcp-core-node')),
    ],
  })).GoogleAuth;
  jest
    .spyOn(googleAuth.prototype, 'getAccessToken')
    .mockImplementation(async function token(this: { scopes: string[] }) {
      state.scopes.push(...this.scopes);
      return 'directory-token';
    });

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  const fetchMock = global.fetch as jest.MockedFunction<typeof fetch>;
  const others = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (!url.href.startsWith(API)) return others(input, init);
    if (state.status) return json(state.status, { error: {} });
    if (url.href.startsWith(`${API}?`))
      return json(200, {
        kind: 'admin#directory#users',
        users: state.deleted,
      });
    const email = decodeURIComponent(url.pathname.split('/').pop()!);
    const user = state.users.find(u => u.primaryEmail === email);
    return user ? json(200, user) : json(404, { error: { code: 404 } });
  });
  return { state };
}
