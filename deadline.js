export class QueryTimeoutError extends Error {
  constructor(timeoutMs, hint = '') {
    const seconds = Math.round(timeoutMs / 100) / 10
    super(
      `Query timed out after ${seconds} s and was cancelled.` +
        (hint ? ` ${hint}` : ''),
    )
    this.name = 'QueryTimeoutError'
    this.code = 'ETIMEOUT'
  }
}

/**
 * Run `work` under a wall-clock deadline covering everything it does: waiting
 * for a pooled connection, opening the transaction and reading the rows.
 *
 * The driver's own requestTimeout is not enough: tedious stops its timer as
 * soon as the first response packet arrives, so a query that starts returning
 * rows and then stalls is never interrupted.
 *
 * `work` receives a deadline handle and must `track()` each request it issues,
 * so the request can be cancelled on expiry. The caller gets the timeout error
 * immediately; `work` keeps running in the background just long enough for the
 * cancellation to be acknowledged and for its own cleanup (rollback, releasing
 * the connection) to complete.
 */
export async function withDeadline(timeoutMs, work, hint) {
  let expired = false
  let tracked = null
  let timer

  const expiry = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      expired = true
      // Reject first so the timeout error wins over the cancellation error.
      reject(new QueryTimeoutError(timeoutMs, hint))
      cancelQuietly(tracked)
    }, timeoutMs)
  })

  const deadline = {
    get expired() {
      return expired
    },
    /** Register the in-flight request; cancels it at once if already expired. */
    track(request) {
      tracked = request
      if (expired) cancelQuietly(request)
      return request
    },
    /** Throw if the deadline has passed, to avoid starting further work. */
    assertActive() {
      if (expired) throw new QueryTimeoutError(timeoutMs, hint)
    },
  }

  try {
    // Promise.race subscribes to both promises, so a late rejection of `work`
    // after the deadline has fired is handled rather than left dangling.
    return await Promise.race([work(deadline), expiry])
  } finally {
    clearTimeout(timer)
  }
}

function cancelQuietly(request) {
  try {
    request?.cancel()
  } catch {
    // Nothing useful to do: the caller is already getting the timeout error.
  }
}
