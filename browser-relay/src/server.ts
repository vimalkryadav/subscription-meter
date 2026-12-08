import { readFileSync } from 'node:fs';
import pg from 'pg';
import { MemoryAudit, PgAudit, type Audit } from './audit.js';
import { PgMemberAuth, StaticMemberAuth, type MemberAuth } from './auth.js';
import { Relay } from './relay.js';

/** Production: members and audit in the platform database. Local: RELAY_STATIC_KEYS='{"key":{"id":"..","name":".."}}'. */
const port = Number(process.env.RELAY_PORT ?? 8191);
let auth: MemberAuth, audit: Audit;
if (process.env.PGHOST) {
  const password = process.env.PGPASSWORD_FILE ? readFileSync(process.env.PGPASSWORD_FILE, 'utf8').trim() : process.env.PGPASSWORD;
  const pool = new pg.Pool({ max: 5, password, application_name: 'browser-relay' });
  pool.on('error', e => console.error('database pool error:', e.message));
  auth = new PgMemberAuth(pool);
  audit = new PgAudit(pool);
} else {
  auth = new StaticMemberAuth(JSON.parse(process.env.RELAY_STATIC_KEYS ?? '{}'));
  audit = new MemoryAudit();
}
const relay = new Relay({ port, auth, audit, basePath: process.env.RELAY_BASE_PATH ?? '/browser', extensionDir: process.env.RELAY_EXTENSION_DIR });
await relay.start();
console.log(`browser relay listening on ${port}`);
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => void relay.stop().finally(() => process.exit(0)));
