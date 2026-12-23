import { mockServices } from '@backstage/backend-test-utils';
import { AdminRoster } from './adminRoster';

const roster = (
  listMembers: () => Promise<never[]>,
  adminGroups = ['gca-admins@example.com'],
) => {
  const logger = mockServices.logger.mock();
  return {
    logger,
    roster: new AdminRoster({
      groups: { listMembers },
      roles: { adminGroups, superAdminGroups: [] },
      logger,
    }),
  };
};

describe('AdminRoster', () => {
  afterEach(() => jest.restoreAllMocks());

  // A library error may quote addresses: its class and code are enough for the log.
  it('logs a failed group read without any address', async () => {
    const r = roster(async () => {
      throw new Error('no access to gca-admins@example.com');
    });
    await expect(r.roster.read()).resolves.toEqual({
      emails: [],
      complete: false,
    });
    expect(r.logger.error).toHaveBeenCalled();
    expect(JSON.stringify(r.logger.error.mock.calls)).not.toContain('@');
  });

  it('says once an hour that there is no administrator', () => {
    const r = roster(async () => [], []);
    let time = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => time);
    time = 1_000_000;
    r.roster.noRecipient(true);
    r.roster.noRecipient(true);
    expect(r.logger.error.mock.calls).toEqual([
      [
        'no administrator to e-mail, gcaLicenseManager.roles.adminGroups is empty',
      ],
    ]);
    time += 61 * 60 * 1000;
    r.roster.noRecipient(true);
    expect(r.logger.error).toHaveBeenCalledTimes(2);
  });
});
