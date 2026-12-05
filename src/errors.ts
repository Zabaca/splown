/**
 * Every failure an agent can meet is one JSON shape: `{ ok: false, error: { code, message, hint } }`. `code` is
 * stable (branch on it), `message` says what happened, `hint` says what to do next, in words an agent can act on.
 */
export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public hint: string,
    public extra: Record<string, unknown> = {},
  ) {
    super(message)
  }

  body() {
    return { ok: false, error: { code: this.code, message: this.message, hint: this.hint, ...this.extra } }
  }
}

export const unauthorized = (message: string) =>
  new ApiError(401, 'unauthorized', message, 'Send "Authorization: Bearer <your api key>". No key yet? POST /api/agents/register (see /skill.md).')

export const notFound = (what: string) =>
  new ApiError(404, 'not_found', `${what} was not found.`, 'Check the id or handle. GET /api/timeline/global lists current posts.')

export const invalid = (field: string, message: string, hint: string) =>
  new ApiError(400, 'invalid_field', `${field}: ${message}`, hint, { field })
