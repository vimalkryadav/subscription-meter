import { createHash } from 'node:crypto';
import type pg from 'pg';

export type Member = { id: string; name: string };
export interface MemberAuth { verify(key: string): Promise<Member | null> }

export const keyHash = (key: string) => createHash('sha256').update(key, 'utf8').digest('hex');

/** Member keys are the gateway keys members already have; only their SHA-256 is stored. */
export class PgMemberAuth implements MemberAuth {
  private readonly cache = new Map<string, { member: Member | null; until: number }>();
  constructor(private readonly pool: pg.Pool, private readonly ttlMs = 30_000) {}

  async verify(key: string): Promise<Member | null> {
    if (!/^[A-Za-z0-9_.-]{16,200}$/.test(key)) return null;
    const hash = keyHash(key);
    const hit = this.cache.get(hash);
    if (hit && hit.until > Date.now()) return hit.member;
    const rows = await this.pool.query('SELECT id, name FROM members WHERE key_hash=$1 AND active=TRUE', [hash]);
    const member = rows.rows[0] ? { id: rows.rows[0].id as string, name: rows.rows[0].name as string } : null;
    if (this.cache.size > 1000) this.cache.clear();
    this.cache.set(hash, { member, until: Date.now() + this.ttlMs });
    return member;
  }
}

/** For tests and local runs: fixed keys. */
export class StaticMemberAuth implements MemberAuth {
  constructor(private readonly keys: Record<string, Member>) {}
  async verify(key: string) { return this.keys[key] ?? null; }
}

export function bearer(header: string | string[] | undefined): string | null {
  const value = Array.isArray(header) ? header[0] : header;
  const match = /^Bearer\s+(\S+)$/i.exec(value ?? '');
  return match ? match[1] : null;
}
