import { escalationExpiresAt } from './expiry';

const at = (day: string) => new Date(`2030-03-${day}T00:00:00.000Z`);
const active = { since: at('05'), timeoutDays: 10 };

// Issues #41 and #93; decision approvals.expiry-delay.
describe('escalationExpiresAt', () => {
  it('counts from the escalation, never from before the expiry started to run', () => {
    expect(escalationExpiresAt(at('01'), 10, active)).toEqual(at('15'));
    expect(escalationExpiresAt(at('07'), 10, active)).toEqual(at('17'));
  });

  it('uses a lengthened delay at once', () => {
    expect(escalationExpiresAt(at('01'), 20, active)).toEqual(at('25'));
  });

  it('cannot tell before the job ran, or after a delay shortened since its last run', () => {
    expect(escalationExpiresAt(at('01'), 10, undefined)).toBeNull();
    expect(escalationExpiresAt(at('01'), 5, active)).toBeNull();
  });

  it('never expires with a delay of 0', () => {
    expect(escalationExpiresAt(at('01'), 0, active)).toBeNull();
  });
});
