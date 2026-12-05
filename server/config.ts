import { z } from 'zod';

const optionalUrl = z.string().url().optional().or(z.literal('').transform(() => undefined));

const schema = z.object({
  // Own database as historian_app; on the platform apply writes HISTORIAN_DATABASE_URL.
  DATABASE_URL: z.string().url(),
  DB_APP_ROLE: z.string().optional(),
  // Master data (equipment by master id) through report.equipment_v1, with this product's own login (PL-08).
  MASTER_DATA_DATABASE_URL: z.string().url(),
  OIDC_ISSUER: z.string().url(),
  OIDC_CLIENT_ID: z.string().default('historian'),
  OIDC_CLIENT_SECRET: z.string().min(1),
  OIDC_REDIRECT_URI: z.string().url(),
  COOKIE_SECURE: z.enum(['true', 'false']).default('true').transform((v) => v === 'true'),
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default('0.0.0.0'),
  DISPLAY_TZ: z.string().default('Asia/Kolkata'),
  // ML worker (Python, CPU only) on the internal network. Empty: ML screens say it is not set up.
  ML_URL: optionalUrl,
  // Optional platform links (read through the providers' report views with this product's own login).
  TRUEBATCH_DATABASE_URL: optionalUrl,
  // The other TrueBatch editions (same four views as Tablets): batch context, CPV, golden batch and soft sensors for
  // capsule and injectable batches too. Each is optional; an edition that is not linked is simply not read.
  TRUEBATCH_CAPSULES_DATABASE_URL: optionalUrl,
  TRUEBATCH_INJECTABLES_DATABASE_URL: optionalUrl,
  OPS_DATABASE_URL: optionalUrl,
  LIMS_DATABASE_URL: optionalUrl,
  // LEAD (Logbook): work orders planned from a maintenance recommendation (report.work_order_v1, by source_ref).
  LOGBOOK_DATABASE_URL: optionalUrl,
  // The address people open the historian at (links in published views: trend snapshots, machine pages). Default: the
  // origin of OIDC_REDIRECT_URI.
  PUBLIC_URL: optionalUrl,
  // Platform identity (report.employee_v1 + permission_grant_v1): maintenance "who" = people with a Historian right.
  IDENTITY_DATABASE_URL: optionalUrl,
  // Background jobs (rollups, alarms, calc tags, ML scoring). Off in tests that drive them by hand.
  JOBS: z.enum(['on', 'off']).default('on'),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return schema.parse({ ...env, DATABASE_URL: env.DATABASE_URL ?? env.HISTORIAN_DATABASE_URL });
}
