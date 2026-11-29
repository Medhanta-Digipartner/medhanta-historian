import postgres from 'postgres';

export type Sql = postgres.Sql;
export type Tx = postgres.TransactionSql;

export interface ConnectOptions {
  // Run as the restricted application role (no UPDATE/DELETE on audit_log).
  role?: string;
  searchPath?: string;
  // A short statement and connect timeout, for a pool that is read inside Operations transactions (master data, P-3).
  statementTimeoutMs?: number;
  connectTimeoutS?: number;
}

export function connect(url: string, { role, searchPath, statementTimeoutMs, connectTimeoutS }: ConnectOptions = {}): Sql {
  // Sessions run in UTC so timestamps never depend on the server's local zone.
  const options = [role && `-c role=${role}`, searchPath && `-c search_path=${searchPath}`].filter(Boolean).join(' ');
  return postgres(url, {
    connection: { TimeZone: 'UTC', ...(options ? { options } : {}), ...(statementTimeoutMs ? { statement_timeout: statementTimeoutMs } : {}) },
    ...(connectTimeoutS ? { connect_timeout: connectTimeoutS } : {}),
    onnotice: () => {},
  });
}
