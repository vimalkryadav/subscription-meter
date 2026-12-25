export function quotaLabel(bucket: string): string {
  return ({ five_hour: 'Five-hour session', seven_day: 'Weekly — all models', seven_day_fable: 'Weekly — Fable' } as Record<string, string>)[bucket] || bucket;
}

/** Only the all-models weekly reset belongs on the account summary. */
export function weeklyReset(windows: readonly { bucket: string; resetsAt: string | null }[], now = Date.now()): string | null {
  const reset = windows.find(window => window.bucket === 'seven_day')?.resetsAt;
  return reset && Date.parse(reset) > now ? reset : null;
}
