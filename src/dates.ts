/** Dates are ISO strings like "2027-06-30". They sort and compare correctly as plain text. */
export type IsoDate = string;

/** True only for real calendar days written as YYYY-MM-DD ("2027-02-30" is false). */
export function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** Adds days to an ISO date, in UTC so a time-zone change can never shift the day. */
export function addDays(date: IsoDate, days: number): IsoDate {
  if (!isIsoDate(date)) {
    throw new RangeError(`not a valid date: ${date}`);
  }
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Today's date in Jakarta. The server may run in UTC, where it is still "yesterday" until 07:00 WIB. */
export function todayInJakarta(now: Date = new Date()): IsoDate {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jakarta" }).format(now);
}
