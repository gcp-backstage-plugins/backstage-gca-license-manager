// The CSV exports of the authorised codes and of the waiting escalations (issues #96, #97), through the started plugin.
import { startWithEscalations } from './__testUtils__/escalations';
import { failAuditOf } from './__testUtils__/auditFailure';
import { ME, OTHER, StartOptions } from './__testUtils__/startedPlugin';
import {
  createTestDatabase,
  describeWithDatabase,
  TestDatabase,
} from './__testUtils__/testDatabase';

const lines = (text: string) => text.split('\r\n').filter(Boolean);

describeWithDatabase('administrators CSV exports (PostgreSQL 16)', () => {
  let db: TestDatabase;
  const started: { stop(): Promise<void> }[] = [];
  beforeEach(async () => {
    db = await createTestDatabase();
  });
  afterEach(async () => {
    for (const plugin of started.splice(0)) await plugin.stop();
    jest.restoreAllMocks();
    await db.drop();
  });

  async function start(options: Partial<StartOptions> = {}) {
    const plugin = await startWithEscalations(db.knex, options);
    started.push(plugin);
    return plugin;
  }
  const audits = (action: string) =>
    db.knex('gca_audit_log').where({ action }).orderBy('id');

  describe('GET /v1/admin/allowlist.csv', () => {
    const codes = () =>
      db.knex('allowed_eligibility_codes').insert(
        Array.from({ length: 60 }, (_, i) => ({
          code: `code${String(i).padStart(2, '0')}`,
          description: i === 0 ? '=HYPERLINK("x")' : 'Engineering',
          added_by: ME,
        })),
      );

    it('gives every code, more than a page, safe against formulas, and is audited', async () => {
      const plugin = await start();
      await codes();
      const res = await plugin.get('/admin/allowlist.csv');
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toMatch(/text\/csv/);
      expect(res.headers['content-disposition']).toContain(
        'gca-approved-codes.csv',
      );
      const [header, ...rows] = lines(res.text);
      expect(header).toBe(
        'Code,Description,Added by,Added on,Active licenses,Waiting requests,Counted',
      );
      expect(rows).toHaveLength(60);
      expect(rows[0]).toMatch(
        /^code00,"'=HYPERLINK\(""x""\)",jane\.doe@example\.com,\d{4}-.*,0,0,yes$/,
      );
      expect(await audits('allowlist.export')).toEqual([
        expect.objectContaining({
          actor: ME,
          details_json: { rows: 60, delimiter: ',' },
        }),
      ]);
    });

    it('takes the semicolon', async () => {
      const plugin = await start();
      await codes();
      const res = await plugin.get('/admin/allowlist.csv?delimiter=%3B');
      expect(lines(res.text)[0]).toBe(
        'Code;Description;Added by;Added on;Active licenses;Waiting requests;Counted',
      );
    });

    it.each(['delimiter=%7C', 'delimiter=', 'limit=5'])(
      'refuses %s',
      async query => {
        const plugin = await start();
        const res = await plugin.get(`/admin/allowlist.csv?${query}`);
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('INVALID_REQUEST');
        expect(await audits('allowlist.export')).toEqual([]);
      },
    );

    it('needs gca.admin.allowlist.manage', async () => {
      const plugin = await start({ denied: ['gca.admin.allowlist.manage'] });
      const res = await plugin.get('/admin/allowlist.csv');
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN');
      expect(await audits('allowlist.export')).toEqual([]);
    });

    it('gives nothing when the audit entry cannot be written', async () => {
      const plugin = await start();
      await codes();
      await failAuditOf(db.knex, 'allowlist.export');
      const res = await plugin.get('/admin/allowlist.csv');
      expect(res.status).toBe(500);
      expect(res.text).not.toContain('code00');
    });
  });

  describe('GET /v1/admin/approvals.csv', () => {
    /** 55 waiting requests, more than a page, and one already decided. */
    async function waiting() {
      const at = new Date('2030-01-01T00:00:00Z').getTime();
      await db.knex('license_requests').insert(
        Array.from({ length: 55 }, (_, i) => ({
          user_email: `p${String(i).padStart(2, '0')}@example.com`,
          status: 'PENDING_ADMIN',
          duration_code: i < 3 ? '3M' : '1M',
          escalated_at: new Date(at + i * 1000),
          escalation_reason: i === 0 ? '=1+1' : 'I need it',
          escalation_org_unit: 'Unit A',
          escalation_project: 'Project B',
          dir_outcome: 'FUNCTIONAL_KO',
          dir_reason: 'No code; ask',
        })),
      );
      await db.knex('license_requests').insert({
        user_email: 'done@example.com',
        status: 'REJECTED',
        duration_code: '1M',
        escalated_at: new Date(at),
        decision: 'REJECTED',
      });
      // Approved and still being processed: not waiting for a decision anymore.
      await db.knex('license_requests').insert({
        user_email: 'approved@example.com',
        status: 'PENDING_ADMIN',
        duration_code: '1M',
        escalated_at: new Date(at),
        decision: 'APPROVED',
      });
    }

    it('gives every waiting request, safe against formulas, and is audited', async () => {
      const plugin = await start();
      await waiting();
      const res = await plugin.get('/admin/approvals.csv');
      expect(res.status).toBe(200);
      expect(res.headers['content-disposition']).toContain(
        'gca-escalated-requests.csv',
      );
      const [header, ...rows] = lines(res.text);
      expect(header).toMatch(/^User,Escalated on,Expires on,Duration asked,/);
      expect(rows).toHaveLength(55);
      expect(rows[0]).toContain('p00@example.com,2030-01-01T00:00:00.000Z,');
      expect(rows[0]).toContain(",'=1+1,");
      expect(res.text).not.toContain('done@example.com');
      expect(res.text).not.toContain('approved@example.com');
      expect(await audits('request.export')).toEqual([
        expect.objectContaining({
          actor: ME,
          details_json: { rows: 55, delimiter: ',', filters: {} },
        }),
      ]);
    });

    it('takes the filters and the order of the list, and the semicolon', async () => {
      const plugin = await start();
      await waiting();
      const res = await plugin.get(
        '/admin/approvals.csv?duration=3M&sort=escalatedAt&order=desc&delimiter=%3B',
      );
      const [header, ...rows] = lines(res.text);
      expect(header).toMatch(/^User;Escalated on;/);
      expect(rows.map(r => r.split(';')[0])).toEqual([
        'p02@example.com',
        'p01@example.com',
        'p00@example.com',
      ]);
      const [audit] = await audits('request.export');
      expect(audit.details_json).toEqual({
        rows: 3,
        delimiter: ';',
        filters: { duration: '3M' },
      });
    });

    it('does not keep what was searched in the audit entry', async () => {
      const plugin = await start();
      await waiting();
      await plugin.get('/admin/approvals.csv?search=p01');
      const [audit] = await audits('request.export');
      expect(audit.details_json).toMatchObject({
        rows: 1,
        filters: { search: true },
      });
    });

    it.each(['delimiter=%09', 'nope=1', 'limit=5', 'sort=nope'])(
      'refuses %s',
      async query => {
        const plugin = await start();
        const res = await plugin.get(`/admin/approvals.csv?${query}`);
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('INVALID_REQUEST');
        expect(await audits('request.export')).toEqual([]);
      },
    );

    it('needs gca.admin.approvals.manage', async () => {
      const plugin = await start({ denied: ['gca.admin.approvals.manage'] });
      const res = await plugin.get('/admin/approvals.csv', OTHER);
      expect(res.status).toBe(403);
      expect(await audits('request.export')).toEqual([]);
    });
  });

  describe.each([
    ['queue', 'queue.export', 'gca-waiting-list.csv', 'Position'],
    ['buffer', 'buffer.export', 'gca-delayed-requests.csv', 'User'],
  ])('GET /v1/admin/%s.csv', (list, action, filename, first) => {
    /** Two entries, as the list holds them. */
    async function entries() {
      for (const email of ['a@example.com', 'b@example.com']) {
        const [{ id }] = await db
          .knex('license_requests')
          .insert({
            user_email: email,
            status: list === 'queue' ? 'QUEUED' : 'BUFFERED',
            duration_code: '1M',
            dir_outcome: 'OK',
          })
          .returning('id');
        await db.knex(`${list}_entries`).insert({
          request_id: id,
          user_email: email,
          ...(list === 'queue' ? {} : { stage: 'LICENSE' }),
        });
      }
    }

    it('is audited with its filters, and takes the semicolon', async () => {
      const plugin = await start();
      await entries();
      const res = await plugin.get(`/admin/${list}.csv?delimiter=%3B`);
      expect(res.status).toBe(200);
      expect(res.headers['content-disposition']).toContain(filename);
      expect(lines(res.text)).toHaveLength(3);
      expect(lines(res.text)[0].split(';')[0]).toBe(first);
      expect(await audits(action)).toEqual([
        expect.objectContaining({
          actor: ME,
          details_json: { rows: 2, delimiter: ';', filters: {} },
        }),
      ]);
    });

    it('keeps the comma by default and records the filters', async () => {
      const plugin = await start();
      await entries();
      const query = list === 'queue' ? 'source=portal' : 'state=PENDING';
      const res = await plugin.get(`/admin/${list}.csv?${query}`);
      expect(lines(res.text)[0]).toContain(`${first},`);
      const [audit] = await audits(action);
      expect(audit.details_json).toEqual({
        rows: 2,
        delimiter: ',',
        filters: Object.fromEntries([query.split('=')]),
      });
    });

    it.each(['delimiter=%7C', 'search=a', 'limit=5'])(
      'refuses %s',
      async query => {
        const plugin = await start();
        const res = await plugin.get(`/admin/${list}.csv?${query}`);
        expect(res.status).toBe(400);
        expect(await audits(action)).toEqual([]);
      },
    );

    it('gives nothing when the audit entry cannot be written', async () => {
      const plugin = await start();
      await entries();
      await failAuditOf(db.knex, action);
      const res = await plugin.get(`/admin/${list}.csv`);
      expect(res.status).toBe(500);
      expect(res.text).not.toContain('a@example.com');
    });

    it('writes no entry without the permission', async () => {
      const plugin = await start({ denied: ['gca.admin.queue.manage'] });
      expect((await plugin.get(`/admin/${list}.csv`)).status).toBe(403);
      expect(await audits(action)).toEqual([]);
    });
  });
});
