import { mockServices } from '@backstage/backend-test-utils';
import { AdminAlerts } from './adminAlerts';

describe('AdminAlerts', () => {
  // A library or database error may quote addresses: its class and code are enough for the log.
  it('logs a failed group read without any address', async () => {
    const logger = mockServices.logger.mock();
    const alerts = new AdminAlerts({
      knex: {} as any,
      notifier: { notify: jest.fn() },
      groups: {
        listMembers: async () => {
          throw new Error('no access to gca-admins@example.com');
        },
      },
      roles: {
        adminGroups: ['gca-admins@example.com'],
        superAdminGroups: [],
      },
      events: { adminNewEscalation: true } as any,
      externalEmailSuffix: '',
      logger,
    });
    await expect(alerts.recipients()).resolves.toEqual([]);
    expect(logger.error).toHaveBeenCalled();
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('@');
  });
});
