const exact = new Intl.NumberFormat();
const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
const billions = new Intl.NumberFormat('en', { maximumFractionDigits: 1, useGrouping: false });
export function short(value: number) {
  if (Math.abs(value) < 1000) return exact.format(value);
  if (Math.abs(value) >= 1e9) return billions.format(value / 1e9) + 'B';
  return compact.format(value);
}

/** Keep the exact count available on hover, to screen readers and on focus of a containing control. */
export function Figure({ value }: { value: number }) {
  const full = exact.format(value);
  if (Math.abs(value) < 1000) return <span>{full}</span>;
  return <span className="figure" title={full}><span aria-hidden="true">{short(value)}</span><span className="sr-only">{full}</span></span>;
}
