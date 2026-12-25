// The reference permission policy adopters copy (issue #79) must follow the permissions this package declares.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { gcaLicenseManagerPermissions, gcaPermissions } from './permissions';

const root = resolve(__dirname, '../../..');
const read = (file: string) => readFileSync(resolve(root, file), 'utf8');

const declared = gcaLicenseManagerPermissions.map(p => p.name).sort();
const actions = new Map(
  gcaLicenseManagerPermissions.map(p => [p.name, p.attributes.action]),
);

const lines = () =>
  read('templates/rbac-policy.csv')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('#'))
    .map(l => l.split(',').map(f => f.trim()));

const policies = () => lines().filter(([type]) => type === 'p');
const bindings = () => lines().filter(([type]) => type === 'g');

const grantsOf = (role: string) =>
  policies()
    .filter(([, r]) => r === `role:default/${role}`)
    .map(([, , name]) => name)
    .sort();

const starting = (prefix: string) => declared.filter(n => n.startsWith(prefix));

describe('templates/rbac-policy.csv', () => {
  it('grants every declared permission, and nothing else', () => {
    expect([...new Set(policies().map(p => p[2]))].sort()).toEqual(declared);
  });

  it('uses the action of each permission, allow only', () => {
    expect(lines().filter(([t]) => t !== 'p' && t !== 'g')).toEqual([]);
    for (const [, , name, action, effect, ...rest] of policies()) {
      expect([name, action, effect, rest]).toEqual([
        name,
        actions.get(name),
        'allow',
        [],
      ]);
    }
  });

  it('gives each role its own permissions only', () => {
    expect(grantsOf('gca-user')).toEqual(starting('gca.license.self.'));
    expect(grantsOf('gca-license-admin')).toEqual(
      [...starting('gca.admin.'), 'gca.observability.read'].sort(),
    );
    expect(grantsOf('gca-finops-reader')).toEqual(['gca.observability.read']);
    expect(grantsOf('gca-operator')).toEqual(starting('gca.superadmin.'));
  });

  it('binds every role, and gives the operators the administrators’ role too', () => {
    const roles = [...new Set(policies().map(p => p[1]))].sort();
    expect([...new Set(bindings().map(g => g[2]))].sort()).toEqual(roles);
    expect(
      bindings()
        .filter(g => g[1] === 'group:default/gca-platform-operators')
        .map(g => g[2])
        .sort(),
    ).toEqual(['role:default/gca-license-admin', 'role:default/gca-operator']);
  });
});

describe('HOW_TO_INTEGRATE.md, permission table', () => {
  it('lists every declared permission once, with its action', () => {
    const rows = [
      ...read('HOW_TO_INTEGRATE.md').matchAll(
        /^\|\s*`(gca\.[a-z.]+)`\s*\|\s*`([a-z]+)`\s*\|/gm,
      ),
    ];
    expect(rows.map(r => r[1]).sort()).toEqual(declared);
    for (const [, name, action] of rows)
      expect([name, action]).toEqual([name, actions.get(name)]);
  });

  // A permission a route of the backend checks does open something.
  it('says of no permission in use that it opens nothing yet', () => {
    const router = read(
      'plugins/gca-license-manager-backend/src/service/adminRouter.ts',
    );
    const used = gcaLicenseManagerPermissions.filter(p => {
      const key = Object.entries(gcaPermissions).find(([, v]) => v === p)![0];
      return new RegExp(`requires\\(gcaPermissions\\.${key}\\)`).test(router);
    });
    expect(used.map(p => p.name)).toContain('gca.admin.queue.manage');
    const table = read('HOW_TO_INTEGRATE.md').split('\n');
    for (const { name } of used)
      expect(table.find(l => l.startsWith(`| \`${name}\``))).not.toContain(
        'Nothing yet',
      );
  });
});
