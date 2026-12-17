import { notFound } from "./errors.js";

/**
 * URL ids arrive as text ("/products/12"). Only plain positive numbers are accepted; anything
 * else ("abc", "1.5", "007", a huge number) can't be a real id, so it is a 404.
 */
export function parseId(value: string, what: string): number {
  if (/^[1-9]\d{0,8}$/.test(value)) {
    return Number(value);
  }
  throw notFound(`${what} ${value} does not exist`);
}
