/** An error the API answers with a specific status and message (never a 500). */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export const notFound = (message: string) => new HttpError(404, message);

/** 409: the request clashes with the current state, e.g. dispatching a shipment twice. */
export const conflict = (message: string) => new HttpError(409, message);

/** 422: the request is well formed, but the rules don't allow it. */
export const notAllowed = (message: string) => new HttpError(422, message);

/** The error body, in the RFC 9457 "problem details" shape the Java project also uses. */
export function problem(status: number, title: string, detail: string, extra: Record<string, unknown> = {}) {
  return { status, title, detail, ...extra };
}

/** Postgres errors carry a five-character code, e.g. 23505 for a unique violation. */
export function pgErrorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

/** The name of the constraint or unique index a Postgres error is about, if any. */
export function pgConstraint(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "constraint" in error && typeof error.constraint === "string") {
    return error.constraint;
  }
  return undefined;
}
