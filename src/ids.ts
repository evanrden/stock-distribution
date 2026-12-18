import { notFound } from "./errors.js";

/** The largest value a PostgreSQL `integer` column can hold. */
export const MAX_ID = 2_147_483_647;

/** JSON Schema for an id in a request body. Bigger numbers would make PostgreSQL fail (a 500). */
export const idSchema = { type: "integer", minimum: 1, maximum: MAX_ID } as const;

/**
 * URL ids arrive as text ("/products/12"). Only plain positive numbers within the integer range
 * are accepted; anything else ("abc", "1.5", "007", a huge number) can't be a real id, so it is a 404.
 */
export function parseId(value: string, what: string): number {
  if (/^[1-9]\d{0,9}$/.test(value) && Number(value) <= MAX_ID) {
    return Number(value);
  }
  throw notFound(`${what} ${value} does not exist`);
}
