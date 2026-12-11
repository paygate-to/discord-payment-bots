/** Exact decimal arithmetic on plain decimal strings, so amounts never pass through floats. */

const SCALE = 18;
const ONE = 10n ** BigInt(SCALE);

/** "12.5" -> 12.5 × 10^18 as a BigInt. Exponents ("1e-7") are accepted; anything else throws. */
export function toFixed(value: string | number): bigint {
  const text = typeof value === 'number' ? numberText(value) : String(value).trim();
  const match = /^(-)?(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(text);
  if (!match) {
    throw new TypeError(`"${text}" is not a decimal number.`);
  }
  const [, sign, int, frac = '', expText] = match;
  let digits = int + frac;
  let point = int.length + (expText ? parseInt(expText, 10) : 0);
  if (point < 0) {
    digits = '0'.repeat(-point) + digits;
    point = 0;
  }
  if (point > digits.length) {
    digits = digits.padEnd(point, '0');
  }
  const whole = digits.slice(0, point) || '0';
  const fraction = digits.slice(point).padEnd(SCALE, '0').slice(0, SCALE);
  const result = BigInt(whole) * ONE + BigInt(fraction);
  return sign ? -result : result;
}

function numberText(value: number): string {
  if (!Number.isFinite(value)) {
    throw new TypeError(`${value} is not a finite number.`);
  }
  return Math.abs(value) < 1e-6 || Math.abs(value) >= 1e21 ? value.toExponential() : String(value);
}

/** BigInt × 10^-18 back to a plain decimal string ("12.5"). */
export function fromFixed(value: bigint): string {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const int = (abs / ONE).toString();
  const frac = (abs % ONE).toString().padStart(SCALE, '0').replace(/0+$/, '');
  return (negative ? '-' : '') + int + (frac ? '.' + frac : '');
}

export function add(a: string, b: string): string {
  return fromFixed(toFixed(a) + toFixed(b));
}

/** a × b, truncated to 18 decimals. */
export function mul(a: string, b: string | number): string {
  return fromFixed((toFixed(a) * toFixed(b)) / ONE);
}

/** a >= b */
export function gte(a: string, b: string): boolean {
  return toFixed(a) >= toFixed(b);
}

/** Rounds half up to `places` decimals, keeping trailing zeros off ("12.5"). */
export function round(value: string, places: number): string {
  const fixed = toFixed(value);
  const unit = 10n ** BigInt(SCALE - places);
  const half = unit / 2n;
  const rounded = ((fixed + (fixed < 0n ? -half : half)) / unit) * unit;
  return fromFixed(rounded);
}
