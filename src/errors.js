/** Every failure here: `code` is for programs, `message` for people. */
export class RigError extends Error {
  constructor(code, message, details = {}) {
    super(message, details.cause ? { cause: details.cause } : undefined)
    this.name = 'RigError'
    this.code = code
    this.status = details.status
    this.retryAfter = details.retryAfter
  }
}

/** The plain-JSON form of any thrown value, as a journal keeps it. */
export function report(error) {
  const known = error instanceof RigError
  return {
    code: known ? error.code : error?.name === 'AbortError' ? 'stopped' : 'failed',
    message: String(error?.message ?? error),
    ...known && error.status !== undefined && { status: error.status },
    ...known && error.retryAfter !== undefined && { retryAfter: error.retryAfter },
  }
}

export const stopped = why => new RigError('stopped', why)
