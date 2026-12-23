import type { PoolConfig } from 'pg';

/**
 * node-postgres treats `sslmode=require` in a URL as full certificate verification, which fails
 * against managed databases signed by their own CA (e.g. Aiven: "self-signed certificate in
 * certificate chain"). We therefore move the SSL decision out of the URL:
 *  - with a CA certificate → encrypted AND verified (recommended);
 *  - without one → encrypted, certificate not verified (libpq "require" semantics).
 * URLs without sslmode (local Docker) are used unchanged.
 */
export function pgConnectionConfig(databaseUrl: string, caCert?: string): Pick<PoolConfig, 'connectionString' | 'ssl'> {
  const url = new URL(databaseUrl);
  const mode = url.searchParams.get('sslmode');
  if (!mode || mode === 'disable') return { connectionString: databaseUrl };
  for (const p of ['sslmode', 'sslrootcert', 'sslcert', 'sslkey', 'uselibpqcompat']) url.searchParams.delete(p);
  const ca = caCert?.trim() ? caCert.replace(/\\n/g, '\n') : undefined;
  return { connectionString: url.toString(), ssl: ca ? { ca, rejectUnauthorized: true } : { rejectUnauthorized: false } };
}
