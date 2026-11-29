import postgres from 'postgres';
import { TEST_DATABASE_URL } from './helpers.js';

// Roles are cluster-wide: create the app role once (the test login switches to it with SET ROLE).
export default async function setup() {
  const sql = postgres(TEST_DATABASE_URL, { onnotice: () => {} });
  await sql`do $$ begin if not exists (select from pg_roles where rolname = 'historian_app') then create role historian_app nologin; end if; end $$`;
  await sql.unsafe('grant historian_app to current_user');
  await sql.end();
}
