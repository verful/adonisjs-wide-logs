import type { WideEventFields } from './wide_event.ts'

/**
 * The part of a queue job's data this module reads and writes.
 * `traceContext` is the one free-form field the queue stores with a job and
 * hands back to the worker that runs it
 */
interface CarryingJob {
  traceContext?: Record<string, string>
}

/**
 * The `traceContext` key that holds a job's dispatcher, as JSON. The queue's
 * OpenTelemetry instrumentation keeps `traceparent`, `tracestate` and
 * `baggage` in the same record; propagators read only their own keys
 */
const KEY = 'wide-logs-dispatched-by'

/**
 * What names a dispatcher: its event, and the ids that event carries
 */
const FIELDS = ['event', 'request_id', 'job_id', 'trace_id', 'span_id'] as const

/**
 * Characters kept of each value. A request id can be whatever a client sent
 * as `x-request-id`
 */
const VALUE_LENGTH = 256

/**
 * Carries the identity of the unit of work that dispatched a job to the
 * job's own event, across processes, with the job's stored data
 */
export const dispatchedBy = {
  /**
   * Store `dispatcher` with each of `jobs`, before the queue pushes them
   */
  write(jobs: CarryingJob[], dispatcher: WideEventFields) {
    const fields = identity(dispatcher)
    if (!fields) {
      return
    }
    const value = JSON.stringify(fields)
    for (const job of jobs) {
      job.traceContext ??= {}
      job.traceContext[KEY] = value
    }
  },

  /**
   * The dispatcher stored with `job`, or nothing when no unit of work
   * dispatched it. The value comes back from the queue's store, so only
   * what `write` could have put there is accepted
   */
  read(job: CarryingJob): WideEventFields | undefined {
    const value = job.traceContext?.[KEY]
    if (typeof value !== 'string') {
      return undefined
    }
    try {
      return identity(JSON.parse(value))
    } catch {
      return undefined
    }
  },
}

/**
 * The fields of `source` that name a dispatcher: non-empty strings under
 * known keys, cut to `VALUE_LENGTH`
 */
function identity(source: unknown): WideEventFields | undefined {
  if (typeof source !== 'object' || source === null) {
    return undefined
  }
  const fields: WideEventFields = {}
  for (const key of FIELDS) {
    const value = (source as WideEventFields)[key]
    if (typeof value === 'string' && value !== '') {
      fields[key] = value.slice(0, VALUE_LENGTH)
    }
  }
  return Object.keys(fields).length > 0 ? fields : undefined
}
