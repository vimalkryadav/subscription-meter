import { createHash } from 'node:crypto';
import type pg from 'pg';

export type Member = { id: string; name: string };
export interface MemberAuth {
  verify(key: string): Promise<Member | null>;
  verifyHash?(hash: string): Promise<Member | null>;
}

export const keyHash = (key: string) => createHash('sha256').update(key, 'utf8').digest('hex');

/** No positive cache: rotation/revocation applies to the next request. */
export class PgMemberAuth implements MemberAuth {
  constructor(private readonly pool: pg.Pool) {}

  async verify(key: string): Promise<Member | null> {
    return /^[A-Za-z0-9_.-]{16,200}$/.test(key) ? this.verifyHash(keyHash(key)) : null;
  }

  async verifyHash(hash: string): Promise<Member | null> {
    const { rows } = await this.pool.query<Member>(`
      SELECT id, name FROM members WHERE key_hash=$1 AND active=TRUE AND gateway_key_active=TRUE
      UNION ALL
      SELECT m.id, m.name FROM member_gateway_keys k JOIN members m ON m.id=k.member_id
      WHERE k.key_hash=$1 AND m.active=TRUE AND k.revoked_at IS NULL`, [hash]);
    return rows.length === 1 ? rows[0] : null;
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
