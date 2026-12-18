import pg from "pg";

// By default node-postgres turns a DATE column into a JavaScript Date at local midnight. On a
// server in UTC+7 that Date prints as the day before in UTC, so "2027-06-30" can come back as
// "2027-06-29". Keeping DATE as the plain "YYYY-MM-DD" text avoids that bug entirely.
pg.types.setTypeParser(pg.types.builtins.DATE, (value) => value);

// BIGINT (and SUM() of integers) arrives as a string, because a JavaScript number can't hold
// every 64-bit value. Our counts are far below that limit, so convert, but fail loudly if one
// ever isn't, instead of silently losing precision.
pg.types.setTypeParser(pg.types.builtins.INT8, (value) => {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) {
    throw new RangeError(`number too large for JavaScript: ${value}`);
  }
  return n;
});

export interface PoolOptions {
  /**
   * How long a statement may wait for a row another transaction has locked before giving up
   * (the API then answers 503, "try again"). Without a limit, one stuck transaction makes every
   * request for the same rows hang.
   */
  lockTimeoutMs?: number;
}

export function createPool(connectionString: string, options: PoolOptions = {}): pg.Pool {
  return new pg.Pool({ connectionString, max: 10, lock_timeout: options.lockTimeoutMs ?? 5000 });
}

export type { Pool, PoolClient } from "pg";
