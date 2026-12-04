import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { connect } from '../server/db.js';
import { identityPeople } from '../server/maintenance.js';
import { TEST_DATABASE_URL } from './helpers.js';

// Finding R8-4 (5 Dec 2026 screen check): maintenance "who" = active employees with any Historian right, read from the
// platform identity views; admin / system accounts left out; null (fall back to the local list) when not readable.
const schema = `idt_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
const id = connect(TEST_DATABASE_URL);

beforeAll(async () => {
  await id.unsafe(`create schema ${schema};
    create table ${schema}.employee_v1 (id uuid primary key, login text, full_name text, active boolean);
    create table ${schema}.permission_grant_v1 (employee_id uuid, product text, code text);
    insert into ${schema}.employee_v1 values
      ('00000000-0000-0000-0000-000000000001', 'eng.tech', 'Tech One', true),
      ('00000000-0000-0000-0000-000000000002', 'eng.head', 'Head Two', true),
      ('00000000-0000-0000-0000-000000000003', 'superadmin', 'Super Admin (demo)', true),
      ('00000000-0000-0000-0000-000000000004', 'left.user', 'Left Four', false),
      ('00000000-0000-0000-0000-000000000005', 'qa.only', 'Other Five', true);
    insert into ${schema}.permission_grant_v1 values
      ('00000000-0000-0000-0000-000000000001', 'historian', 'historian.data.read'),
      ('00000000-0000-0000-0000-000000000002', 'historian', 'historian.maintenance.plan'),
      ('00000000-0000-0000-0000-000000000002', 'historian', 'historian.data.read'),
      ('00000000-0000-0000-0000-000000000003', 'historian', 'historian.maintenance.plan'),
      ('00000000-0000-0000-0000-000000000004', 'historian', 'historian.data.read'),
      ('00000000-0000-0000-0000-000000000005', 'qms', 'qms.read');`);
});
afterAll(async () => { await id.unsafe(`drop schema ${schema} cascade`); await id.end(); });

describe('R8-4 maintenance "who" from the platform identity', () => {
  it('lists active people with any Historian right, once each, without admin accounts', async () => {
    expect((await identityPeople(id, schema))!.map((p) => p.name)).toEqual(['Head Two', 'Tech One']);
  });
  it('gives null when not linked or not readable (the screen then uses the local list)', async () => {
    expect(await identityPeople(undefined, schema)).toBeNull();
    expect(await identityPeople(id, 'no_such_schema')).toBeNull();
  });
});
