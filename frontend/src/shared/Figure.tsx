const exact = new Intl.NumberFormat();
const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });
export const short = (value: number) => compact.format(value);
/** Rounded for reading (1.2K, 3.7M); the exact figure stays available on hover. */
export const Figure = ({ value }: { value: number }) => <span title={exact.format(value)}>{short(value)}</span>;
