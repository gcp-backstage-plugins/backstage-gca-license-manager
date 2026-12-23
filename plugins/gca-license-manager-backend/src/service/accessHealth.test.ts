import { mockServices } from '@backstage/backend-test-utils';
import { createSimulatedCloudIdentityGroupsClient } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import { createAccessHealth } from './accessHealth';
import { createGroupsCredentials } from './credentials';

const ME = 'jane.doe@example.com';
const A = 'gca-a@example.com';
const B = 'gca-b@example.com';
const MINUTE = 60 * 1000;

function setup(members: Record<string, string[]>, timeoutMs = 20) {
  const groups = createSimulatedCloudIdentityGroupsClient(members);
  const calls = jest.spyOn(groups, 'listMembers');
  let at = new Date('2030-03-10T09:00:00Z');
  const access = createAccessHealth({
    credentials: createGroupsCredentials(groups, Object.keys(members)),
    shadowMode: false,
    logger: mockServices.logger.mock(),
    now: () => at,
    timeoutMs,
  });
  const later = (ms: number) => (at = new Date(at.getTime() + ms));
  const since = new Date('2030-03-01T00:00:00Z');
  return {
    groups,
    calls,
    later,
    now: () => at,
    check: (assigned = since) => access(ME, assigned),
  };
}

describe('access group health', () => {
  it('is MISSING when one of the target groups lacks the holder', async () => {
    const s = setup({ [A]: [ME], [B]: [] });
    expect(await s.check()).toBe('MISSING');
  });

  it('asks again after five minutes', async () => {
    const s = setup({ [A]: [ME] });
    expect(await s.check()).toBe('OK');
    await s.groups.removeMember(A, ME);
    s.later(4 * MINUTE);
    expect(await s.check()).toBe('OK');
    s.later(2 * MINUTE);
    expect(await s.check()).toBe('MISSING');
  });

  it('asks again for a license assigned after the last answer: a new holder is not MISSING', async () => {
    const s = setup({ [A]: [] });
    expect(await s.check()).toBe('MISSING');
    await s.groups.addMember(A, ME);
    s.later(MINUTE);
    expect(await s.check(s.now())).toBe('OK');
  });

  it('asks again one minute after a failure', async () => {
    const s = setup({ [A]: [ME] });
    s.calls.mockRejectedValueOnce(new Error('down'));
    expect(await s.check()).toBe('UNKNOWN');
    s.later(2 * MINUTE);
    expect(await s.check()).toBe('OK');
  });

  it('a late failure of an older read says nothing about the newer answer', async () => {
    const s = setup({ [A]: [] }, 60_000);
    let fail!: (e: Error) => void;
    s.calls.mockReturnValueOnce(new Promise((_, reject) => (fail = reject)));
    const older = s.check();
    s.later(6 * MINUTE);
    expect(await s.check()).toBe('MISSING');
    fail(new Error('down'));
    expect(await older).toBe('UNKNOWN');
    await s.groups.addMember(A, ME);
    s.later(MINUTE / 2);
    expect(await s.check(s.now())).toBe('OK');
  });

  it('gives up on a silent Google: UNKNOWN', async () => {
    const s = setup({ [A]: [ME] });
    s.calls.mockReturnValue(new Promise(() => {}));
    expect(await s.check()).toBe('UNKNOWN');
  });

  it('shares one call between concurrent displays', async () => {
    const s = setup({ [A]: [ME] });
    await Promise.all([s.check(), s.check(), s.check()]);
    expect(s.calls).toHaveBeenCalledTimes(1);
  });
});
