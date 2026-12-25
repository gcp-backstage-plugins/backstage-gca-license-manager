import { GCA_EVENTS, renderNotification } from './templates';

const at = new Date('2030-03-10T09:00:00Z');

// spec §8.5, §10 `notifications.events`; fork-lessons-brief §6 (user guide in every footer); oracle: internal/service/notify.go
describe('notification templates', () => {
  it('renders every event of spec §10 with a subject and a body', () => {
    for (const event of GCA_EVENTS) {
      const r = renderNotification(
        event,
        { email: 'jane.doe@example.com', at },
        { userGuide: '' },
      );
      expect(r.subject).not.toBe('');
      expect(r.text).toContain('Hello');
    }
  });

  it('ends every user e-mail with the user guide link, and hides an empty link', () => {
    const withLink = renderNotification(
      'licenseAssigned',
      {
        email: 'a@example.com',
        at,
        expiresAt: at,
        durationLabel: '1 month',
        unusedDays: 7,
      },
      { userGuide: 'https://docs.portal.test/gca' },
    );
    expect(withLink.text).toMatch(
      /User guide: https:\/\/docs\.portal\.test\/gca\s*$/,
    );
    const without = renderNotification(
      'licenseAssigned',
      { email: 'a@example.com', at },
      { userGuide: '' },
    );
    expect(without.text).not.toMatch(/User guide/);
  });

  it('tells the administrators which call Google refused, and where to look', () => {
    const r = renderNotification(
      'adminAccessRefused',
      {
        email: 'a@example.com',
        at,
        toAdmin: true,
        refusedCall: 'licensePool.get: HTTP 403',
        requestId: 7,
      },
      { userGuide: '', adminGuide: 'https://docs.portal.test/gca-admin' },
    );
    expect(r.text).toContain('licensePool.get: HTTP 403');
    expect(r.text).toContain('#7');
    expect(r.text).toContain('docs/iam-permissions.md');
    expect(r.text).toMatch(/Administrator guide: /);
  });

  it('names the reason of a removal and the queue position of a displaced user', () => {
    expect(
      renderNotification(
        'removedUnused',
        { email: 'a@example.com', at, unusedDays: 7 },
        { userGuide: '' },
      ).text,
    ).toContain('not used for the last 7 days');
    const sub = renderNotification(
      'removedSubscription',
      { email: 'a@example.com', at, queuePosition: 3 },
      { userGuide: '' },
    );
    expect(sub.subject).toMatch(/waiting list/);
    expect(sub.text).toContain('#3');
  });

  it('says who approved or reserved (assigned-by on every path)', () => {
    expect(
      renderNotification(
        'requestApproved',
        { email: 'a@example.com', at, actor: 'admin@example.com' },
        { userGuide: '' },
      ).text,
    ).toContain('admin@example.com');
    expect(
      renderNotification(
        'licenseReserved',
        { email: 'a@example.com', at, actor: 'admin@example.com' },
        { userGuide: '' },
      ).text,
    ).toContain('admin@example.com');
  });

  it('gives the rejection reason and the expiry reminder date', () => {
    expect(
      renderNotification(
        'requestRejected',
        { email: 'a@example.com', at, reason: 'Not this quarter' },
        { userGuide: '' },
      ).text,
    ).toContain('Not this quarter');
    expect(
      renderNotification(
        'expiryReminder',
        { email: 'a@example.com', at, expiresAt: at, daysLeft: 7 },
        { userGuide: '' },
      ).text,
    ).toContain('2030-03-10');
  });
  it('ends an alert to an administrator with their guide, also when it is about nobody', () => {
    const { text } = renderNotification(
      'removedAdmin',
      { email: 'admin@example.com', at, toAdmin: true },
      {
        userGuide: 'https://docs.portal.test/user',
        adminGuide: 'https://docs.portal.test/admin',
      },
    );
    expect(text).toMatch(
      /Administrator guide: https:\/\/docs\.portal\.test\/admin\s*$/,
    );
    expect(text).not.toMatch(/User guide/);
  });
});

it('names the access stage "project access" in the e-mails, never credentials', () => {
  const vars = { email: 'jane.doe@example.com', at, stage: 'CREDENTIALS' };
  for (const [event, more] of [
    ['buffered', {}],
    ['requestFailed', { requester: 'john.roe@example.com', requestId: 7 }],
  ] as const) {
    const { text } = renderNotification(
      event,
      { ...vars, ...more },
      { userGuide: '' },
    );
    expect(text).toContain('project access');
    expect(text).not.toMatch(/credentials/i);
  }
});

describe('the alert about holders left out of the access groups', () => {
  it('names them, at most twenty, and counts the others', () => {
    const holders = Array.from({ length: 23 }, (_, i) => `h${i}@example.com`);
    const r = renderNotification(
      'adminAccessLeftOut',
      { email: 'a@example.com', at, toAdmin: true, holders },
      { userGuide: '' },
    );
    expect(r.text).toContain('h19@example.com');
    expect(r.text).not.toContain('h20@example.com');
    expect(r.text).toContain('and 3 more');
  });
});

describe('the tenth alert within an hour', () => {
  const vars = {
    email: 'a@example.com',
    at,
    toAdmin: true,
    lastAlert: true,
    requester: 'b@example.com',
  };
  it.each(['adminRequestHeld', 'adminAccessLeftOut'] as const)(
    'says of %s that the next ones wait, not that they are lost',
    event => {
      const { text } = renderNotification(event, vars, { userGuide: '' });
      expect(text).toContain('wait and leave together in one e-mail');
      expect(text).not.toContain('not e-mailed');
    },
  );
  it('keeps the words of the other alerts', () => {
    const { text } = renderNotification('adminNewEscalation', vars, {
      userGuide: '',
    });
    expect(text).toContain('not e-mailed until the rate drops');
  });
});

// A license Google had given to someone gone: what became of the access added for their request.
describe('the alert about a license recorded without access', () => {
  const vars = {
    email: 'a@example.com',
    at,
    toAdmin: true,
    requester: 'b@example.com',
    requestId: 3,
  };
  const text = (access: 'taken' | 'pending' | 'manual' | 'none') =>
    renderNotification(
      'adminRequestHeld',
      { ...vars, recordedAccess: access },
      { userGuide: '' },
    ).text;

  it('says the access is taken back only when it was', () => {
    expect(text('taken')).toContain(
      'the access added for this request is taken back',
    );
    for (const other of ['pending', 'manual', 'none'] as const)
      expect(text(other)).not.toContain('is taken back');
  });
  it('says that a removal that failed is tried again', () => {
    expect(text('pending')).toContain(
      'The access added for this request could not be taken back yet: it is tried again at each run.',
    );
  });
  it('asks for a removal by hand when the access could not be told', () => {
    expect(text('manual')).toContain(
      'it could not be taken back: remove it by hand in the access groups',
    );
  });
  it('says so when no access was added', () => {
    expect(text('none')).toContain('No access was added for this request.');
  });
});
