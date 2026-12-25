import {
  DIRECTORY_FIELDS,
  DirectoryField,
} from '@gcp-backstage/backstage-plugin-gca-license-manager-common';
import { createSimulatedDirectoryProvider } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  createSimulatedDirectory,
  departure,
  DirectoryUnavailableError,
  fromGcpCoreDirectory,
  lookupWithTimeout,
} from './directory';

// spec §11.2 e-mail markers of the deterministic simulator
describe('simulated directory', () => {
  const dir = createSimulatedDirectory({
    eligibilityCode: 'SIM0001',
    status: 'ACTIVE',
  });
  it('answers an active, eligible account by default', async () => {
    expect(await dir.lookupUser('jane.doe@example.com')).toMatchObject({
      email: 'jane.doe@example.com',
      status: 'ACTIVE',
      eligibilityCode: 'SIM0001',
      isExternal: false,
    });
  });
  it.each([
    ['a.ko@example.com', { status: 'INACTIVE' }],
    ['a.nocode@example.com', { eligibilityCode: undefined }],
    ['a.badcode@example.com', { eligibilityCode: 'BADCODE9' }],
    ['a.ext@example.com', { isExternal: true }],
  ])('%s', async (email, want) => {
    expect(await dir.lookupUser(email)).toMatchObject(want);
  });
  it('does not know a ghost', async () => {
    expect(await dir.lookupUser('a.ghost@example.com')).toBeNull();
  });
  it('fails technically on edslow (timeout) and ederr (503)', async () => {
    await expect(dir.lookupUser('a.ederr@example.com')).rejects.toBeInstanceOf(
      DirectoryUnavailableError,
    );
    await expect(
      lookupWithTimeout(dir, 'a.edslow@example.com', 50),
    ).rejects.toBeInstanceOf(DirectoryUnavailableError);
  });
});

describe('gcp-core directory adapter (spec §8.1 field mapping)', () => {
  const core = createSimulatedDirectoryProvider([
    {
      email: 'jane.doe@example.com',
      displayName: 'Jane',
      activity: 'active',
      attributes: {
        jobCode: 'AB12',
        businessUnit: 'R&D',
        site: 'Site A',
        contractor: 'true',
      },
    },
    { email: 'left@example.com', activity: 'inactive', attributes: {} },
    { email: 'unsure@example.com', activity: 'unknown', attributes: {} },
  ]);
  const mapping = {
    status: 'status',
    eligibilityCode: 'jobCode',
    businessUnit: 'businessUnit',
    division: 'division',
    site: 'site',
    country: 'country',
    jobTitle: 'jobTitle',
    managerName: 'managerName',
    costCenter: 'costCenter',
    isExternal: 'contractor',
  };
  const dir = fromGcpCoreDirectory(core, mapping);
  it('maps the attributes; status from `activity` when no status attribute', async () => {
    expect(await dir.lookupUser('Jane.Doe@example.com')).toMatchObject({
      email: 'jane.doe@example.com',
      status: 'ACTIVE',
      eligibilityCode: 'AB12',
      businessUnit: 'R&D',
      site: 'Site A',
      isExternal: true,
    });
    expect(await dir.lookupUser('left@example.com')).toMatchObject({
      status: 'INACTIVE',
    });
    expect(await dir.lookupUser('nobody@example.com')).toBeNull();
  });
  it('maps an `unknown` activity to an unknown (empty) status, never to INACTIVE', async () => {
    expect((await dir.lookupUser('unsure@example.com'))?.status).toBe('');
  });
  it('turns a provider error into a technical KO', async () => {
    const broken = fromGcpCoreDirectory(
      {
        id: 'x',
        getAccount: async () => {
          throw new Error('503');
        },
        getActivity: async () => 'unknown',
        getAccounts: async () => new Map(),
      },
      mapping,
    );
    await expect(broken.lookupUser('a@example.com')).rejects.toBeInstanceOf(
      DirectoryUnavailableError,
    );
  });

  // Coordinator defect class 1: inactive only from a lookup that names the account's activity.
  it('maps a missing activity to an unknown (empty) status, never to INACTIVE', async () => {
    const d = fromGcpCoreDirectory(
      {
        id: 'p',
        getAccount: async (email: string) =>
          ({ email, attributes: {} } as never),
      } as never,
      Object.fromEntries(
        [
          'status',
          'eligibilityCode',
          'businessUnit',
          'division',
          'site',
          'country',
          'jobTitle',
          'managerName',
          'costCenter',
          'isExternal',
        ].map(f => [f, f]),
      ) as never,
    );
    expect((await d.lookupUser('a@example.com'))?.status).toBe('');
  });
});

describe('the external flag of a gcp-core account', () => {
  const mapping = Object.fromEntries(
    DIRECTORY_FIELDS.map(f => [f, f]),
  ) as Record<DirectoryField, string>;

  it.each([
    [undefined, undefined],
    ['', undefined],
    ['false', false],
    ['yes', true],
  ])('reads %s as %s', async (value, expected) => {
    const directory = fromGcpCoreDirectory(
      {
        id: 'hr',
        getAccount: async (email: string) => ({
          email,
          activity: 'active',
          attributes: value === undefined ? {} : { isExternal: value },
        }),
      } as any,
      mapping,
    );
    const account = await directory.lookupUser('jane@example.com');
    expect(account?.isExternal).toBe(expected);
  });
});

describe('departure', () => {
  // An adopter who lists INACTIVE as allowed: that status is no departure then (issue #135).
  it('is not read from a status the adopter allows', () => {
    const account = { status: 'INACTIVE' };
    expect(departure(account, 'hr-system', ['ACTIVE'])).toBe('inactive');
    expect(
      departure(account, 'hr-system', ['ACTIVE', 'INACTIVE']),
    ).toBeUndefined();
  });
});
