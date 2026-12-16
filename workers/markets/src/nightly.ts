// The nightly's calendar: a night is 22:30 UTC on a weekday, after the US close. The desk object
// keeps its own alarm at the next one (src/objects/desk.ts). Times are ms since the epoch; a night
// is named by its UTC date.

const DAY_MS = 24 * 60 * 60 * 1000;
const NIGHT_MS = (22 * 60 + 30) * 60 * 1000;

const nightOfDay = (at: number) => Math.floor(at / DAY_MS) * DAY_MS + NIGHT_MS;
const onWeekday = (at: number) => ![0, 6].includes(new Date(at).getUTCDay());

/** The first night after `at`. */
export function nextNight(at: number): number {
  let night = nightOfDay(at);
  while (night <= at || !onWeekday(night)) night += DAY_MS;
  return night;
}

/** The last night at or before `at`. */
export function latestNight(at: number): number {
  let night = nightOfDay(at);
  while (night > at || !onWeekday(night)) night -= DAY_MS;
  return night;
}

/** A night's date, YYYY-MM-DD. */
export const nightDate = (night: number): string => new Date(night).toISOString().slice(0, 10);

/** When the night of `date` (YYYY-MM-DD) begins. */
export const nightStart = (date: string): Date =>
  new Date(Date.parse(`${date}T00:00:00.000Z`) + NIGHT_MS);

/** The key of a night's ingest on the service: the same for every desk, so they share one. */
export const nightlyIngestKey = (date: string): string => `nightly_${date.replaceAll('-', '')}`;
