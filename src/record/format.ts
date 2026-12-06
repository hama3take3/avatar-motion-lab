/** Small formatting helpers shared by all CSV writers. Numbers: plain decimals, '.' separator, no locale. */

/** Fixed-decimal number; NaN / Infinity / null -> empty cell; "-0.000" -> "0.000". */
export function num(v: number | null | undefined, digits: number): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '';
  const s = v.toFixed(digits);
  return s.charCodeAt(0) === 45 && Number(s) === 0 ? s.slice(1) : s;
}

export const iso = (epochMs: number): string => new Date(epochMs).toISOString();

/** RFC 4180 quoting; line breaks inside a field are replaced by a space so that one row = one line. */
export function text(v: unknown): string {
  const s = String(v ?? '').replace(/[\r\n]+/g, ' ');
  return /[",]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export const bool01 = (v: boolean | null | undefined): string => (v === null || v === undefined ? '' : v ? '1' : '0');

/** "HH:MM:SS.mmm" from the SDK's avatar posture time [h, m, s, ms] (time of day of the sender, not UTC). */
export function postureTimeText(t: number[] | null): string {
  if (!t || t.length < 4) return '';
  const p = (n: number, w: number) => String(Math.trunc(n)).padStart(w, '0');
  return `${p(t[0], 2)}:${p(t[1], 2)}:${p(t[2], 2)}.${p(t[3], 3)}`;
}

/** "RightUpLeg" -> "right_up_leg", "mixamorig:LeftHand" -> "left_hand", "Spine1" -> "spine1". */
export function snake(name: string): string {
  const b = name.slice(name.lastIndexOf(':') + 1);
  return b
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toLowerCase() || 'joint';
}

/** Unique column prefixes for the joints (collisions get a numeric suffix, order preserved). */
export function jointKeys(names: string[]): string[] {
  const seen = new Map<string, number>();
  return names.map((n) => {
    const k = snake(n);
    const c = (seen.get(k) ?? 0) + 1;
    seen.set(k, c);
    return c === 1 ? k : `${k}_${c}`;
  });
}
