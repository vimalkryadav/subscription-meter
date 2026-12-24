export const clamp = (n: number, min = 0, max = 1) => Math.min(max, Math.max(min, n));
export function scale(min: number, max: number, start: number, end: number) {
  return (n: number) => (min === max ? (start + end) / 2 : start + clamp((n - min) / (max - min)) * (end - start));
}
// Keep the actual estimate for labels, even when the marker hits the cap.
export function projection(spent: number, cap: number, elapsed: number) {
  const projected = elapsed > 0 ? spent / clamp(elapsed) : null;
  const fraction = (amount: number) => (cap > 0 ? clamp(amount / cap) : amount > 0 ? 1 : 0);
  return { projected, used: fraction(spent), marker: projected === null ? null : fraction(projected) };
}
