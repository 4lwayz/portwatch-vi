// The step of a "time ago" label, shared by the pages that show one.

/**
 * Unit and count for an age in seconds, rounded down (so 59.9 minutes is 59m, never 60m).
 * Returns null from 30 days on, where the date itself reads clearer than "43d ago".
 * @param {number} seconds
 * @returns {{unit: 'seconds'|'minutes'|'hours'|'days', n: number} | null}
 */
export function agoParts(seconds) {
  const s = Math.max(0, Math.floor(seconds));
  if (s < 60) return { unit: 'seconds', n: s };
  if (s < 3600) return { unit: 'minutes', n: Math.floor(s / 60) };
  if (s < 86400) return { unit: 'hours', n: Math.floor(s / 3600) };
  if (s < 30 * 86400) return { unit: 'days', n: Math.floor(s / 86400) };
  return null;
}
