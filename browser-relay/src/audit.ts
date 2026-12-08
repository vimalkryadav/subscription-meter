import type pg from 'pg';

export type AuditEvent = {
  memberId: string; kind: 'connect' | 'disconnect' | 'tool'; deviceId?: string; deviceName?: string; sessionId?: string;
  tool?: string; summary?: string; ok?: boolean; error?: string; durationMs?: number;
};
export interface Audit { record(event: AuditEvent): void }

/** Every connection and agent action is kept (never deleted). Typed text is never stored. */
export class PgAudit implements Audit {
  constructor(private readonly pool: pg.Pool) {}
  record(e: AuditEvent) {
    this.pool.query(`INSERT INTO browser_events(member_id,kind,device_id,device_name,session_id,tool,summary,ok,error,duration_ms)
                     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [e.memberId, e.kind, e.deviceId ?? null, e.deviceName?.slice(0, 100) ?? null, e.sessionId ?? null, e.tool ?? null,
       e.summary?.slice(0, 500) ?? null, e.ok ?? null, e.error?.slice(0, 500) ?? null, e.durationMs ?? null])
      .catch(err => console.error('audit write failed:', err.message));
  }
}

export class MemoryAudit implements Audit {
  readonly events: AuditEvent[] = [];
  record(e: AuditEvent) { this.events.push(e); }
}

/** Keys of what was acted on, never what was typed. */
const HIDDEN = new Set(['text', 'value', 'values', 'fields', 'code', 'function', 'expression', 'promptText', 'paths']);
export function summarize(args: Record<string, unknown> | undefined): string {
  if (!args) return '';
  return Object.entries(args).map(([k, v]) => HIDDEN.has(k) ? `${k}=<hidden>` : `${k}=${typeof v === 'string' ? v.slice(0, 120) : JSON.stringify(v)?.slice(0, 120)}`).join(' ');
}
