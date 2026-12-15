import type { Router } from '@adonisjs/core/http'
import { Job, tracingChannels } from '@adonisjs/queue'
import { test } from '@japa/runner'
import { context, trace } from '@opentelemetry/api'
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks'
import { setTimeout as sleep } from 'node:timers/promises'

import { defineConfig, wideEvents } from '../../index.ts'
import type { FakeSink } from '../../src/sink.ts'
import { createWideLogsApp } from '../helpers/wide_logs.ts'

const TRACE_ID = '0af7651916cd43dd8448eb211c80319c'
const SPAN_ID = 'b7ad6b7169203331'
const TRACEPARENT = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'
const STORED_KEY = 'wide-logs-dispatched-by'

type TraceContext = Record<string, string>

/**
 * Runs long enough to write `job.progress` at a 20 ms interval
 */
class SyncCatalogJob extends Job<Record<string, never>> {
  async execute() {
    await sleep(70)
  }
}

class SendReceiptJob extends Job<Record<string, never>> {
  async execute() {}
}

class SweepCatalogsJob extends Job<Record<string, never>> {
  async execute() {
    await SendReceiptJob.dispatch({})
  }
}

const config = { wide_logs: defineConfig({ queue: { progressInterval: 20 } }) }

const syncRoute = (router: Router) =>
  router.post('/catalogs/sync', async () => {
    await SyncCatalogJob.dispatch({})
    return ''
  })

/**
 * A server middleware that runs the request inside an OpenTelemetry span,
 * as the HTTP instrumentation of a traced app does
 */
const tracedRequests = async () => ({
  default: class {
    handle(_: unknown, next: () => Promise<void>) {
      return context.with(trace.setSpan(context.active(), span()), next)
    }
  },
})

function span() {
  return trace.wrapSpanContext({ traceId: TRACE_ID, spanId: SPAN_ID, traceFlags: 1 })
}

function enableTracing(cleanup: (handler: () => void) => void) {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable())
  cleanup(() => context.disable())
}

/**
 * Change the trace context of every job dispatched from now on, as the
 * queue's OpenTelemetry instrumentation does from the same channel
 */
function onDispatch(
  cleanup: (handler: () => void) => void,
  change: (traceContext: TraceContext) => void
) {
  const onStart = (message: unknown) => {
    for (const job of (message as { jobs: { traceContext?: TraceContext }[] }).jobs) {
      job.traceContext ??= {}
      change(job.traceContext)
    }
  }
  tracingChannels.dispatchChannel.start.subscribe(onStart)
  cleanup(() => tracingChannels.dispatchChannel.start.unsubscribe(onStart))
}

/**
 * `dispatched_by` on each event the job wrote: started, progress, finished
 */
async function dispatchersOf(events: FakeSink, jobName: string) {
  const ofJob = (fields: Record<string, unknown>) =>
    (fields['job'] as { name: string }).name === jobName
  await events.waitFor('job.finished', { where: ofJob })
  return ['job.started', 'job.progress', 'job.finished'].map(
    (name) => events.named(name).find(({ fields }) => ofJob(fields))?.fields['dispatched_by']
  )
}

test.group('Job dispatchers', () => {
  test('names the request that dispatched a job on every event of the job', async ({
    assert,
    cleanup,
  }) => {
    const { url, events, close } = await createWideLogsApp({
      jobs: [SyncCatalogJob],
      config,
      routes: syncRoute,
    })
    cleanup(close)

    await fetch(`${url}/catalogs/sync`, { method: 'POST', headers: { 'x-request-id': 'req-42' } })
    const request = await events.waitFor('http.request')

    assert.equal(request.fields['request_id'], 'req-42')
    const dispatcher = { event: 'http.request', request_id: 'req-42' }
    assert.deepEqual(await dispatchersOf(events, 'SyncCatalogJob'), [
      dispatcher,
      dispatcher,
      dispatcher,
    ])
  })

  test('names the unit of work that dispatched a job', async ({ assert, cleanup }) => {
    const { events, close } = await createWideLogsApp({ jobs: [SyncCatalogJob], config })
    cleanup(close)

    await wideEvents.run('catalogs.swept', {}, async () => {
      await SyncCatalogJob.dispatch({})
    })

    const dispatcher = { event: 'catalogs.swept' }
    assert.deepEqual(await dispatchersOf(events, 'SyncCatalogJob'), [
      dispatcher,
      dispatcher,
      dispatcher,
    ])
  })

  test('adds the trace ids of a traced request', async ({ assert, cleanup }) => {
    enableTracing(cleanup)
    const { url, events, close } = await createWideLogsApp({
      jobs: [SyncCatalogJob],
      config,
      routes: syncRoute,
      serverMiddleware: [tracedRequests, () => import('../../src/http/wide_logs_middleware.ts')],
    })
    cleanup(close)

    await fetch(`${url}/catalogs/sync`, { method: 'POST', headers: { 'x-request-id': 'req-42' } })

    const dispatcher = {
      event: 'http.request',
      request_id: 'req-42',
      trace_id: TRACE_ID,
      span_id: SPAN_ID,
    }
    assert.deepEqual(await dispatchersOf(events, 'SyncCatalogJob'), [
      dispatcher,
      dispatcher,
      dispatcher,
    ])
  })

  test('adds the trace ids of a traced unit of work', async ({ assert, cleanup }) => {
    enableTracing(cleanup)
    const { events, close } = await createWideLogsApp({ jobs: [SyncCatalogJob], config })
    cleanup(close)

    await context.with(trace.setSpan(context.active(), span()), () =>
      wideEvents.run('catalogs.swept', {}, async () => {
        await SyncCatalogJob.dispatch({})
      })
    )

    const dispatcher = { event: 'catalogs.swept', trace_id: TRACE_ID, span_id: SPAN_ID }
    assert.deepEqual(await dispatchersOf(events, 'SyncCatalogJob'), [
      dispatcher,
      dispatcher,
      dispatcher,
    ])
  })

  test('names the job that dispatched a job', async ({ assert, cleanup }) => {
    const { events, close } = await createWideLogsApp({ jobs: [SweepCatalogsJob, SendReceiptJob] })
    cleanup(close)

    await SweepCatalogsJob.dispatch({})
    const sweep = await events.waitFor('job.finished', {
      where: (fields) => (fields['job'] as { name: string }).name === 'SweepCatalogsJob',
    })

    const dispatcher = { event: 'job.finished', job_id: (sweep.fields['job'] as { id: string }).id }
    assert.deepEqual(await dispatchersOf(events, 'SendReceiptJob'), [
      dispatcher,
      undefined,
      dispatcher,
    ])
  })

  test('names no dispatcher for a job nothing dispatched, traced or not', async ({
    assert,
    cleanup,
  }) => {
    onDispatch(cleanup, (traceContext) => {
      traceContext['traceparent'] = TRACEPARENT
    })
    const { events, close } = await createWideLogsApp({ jobs: [SyncCatalogJob], config })
    cleanup(close)

    await SyncCatalogJob.dispatch({})
    await events.waitFor('job.finished')

    assert.isNotEmpty(events.named('job.progress'))
    for (const { fields } of events.events) {
      assert.notProperty(fields, 'dispatched_by')
    }
  })

  test("stores the dispatcher beside the queue's own trace context", async ({
    assert,
    cleanup,
  }) => {
    const stored: (TraceContext | undefined)[] = []
    const onExecute = (message: unknown) => {
      stored.push((message as { job: { traceContext?: TraceContext } }).job.traceContext)
    }
    tracingChannels.executeChannel.start.subscribe(onExecute)
    cleanup(() => tracingChannels.executeChannel.start.unsubscribe(onExecute))
    onDispatch(cleanup, (traceContext) => {
      traceContext['traceparent'] = TRACEPARENT
    })
    const { events, close } = await createWideLogsApp({ jobs: [SendReceiptJob] })
    cleanup(close)
    onDispatch(cleanup, (traceContext) => {
      traceContext['baggage'] = 'tenant=acme'
    })

    await wideEvents.run('order.paid', {}, async () => {
      await SendReceiptJob.dispatch({})
    })
    const job = await events.waitFor('job.finished')

    assert.deepEqual(stored, [
      {
        traceparent: TRACEPARENT,
        [STORED_KEY]: '{"event":"order.paid"}',
        baggage: 'tenant=acme',
      },
    ])
    assert.deepEqual(job.fields['dispatched_by'], { event: 'order.paid' })
  })

  test('cuts a request id the client made too long', async ({ assert, cleanup }) => {
    const { url, events, close } = await createWideLogsApp({
      jobs: [SendReceiptJob],
      routes: (router) =>
        router.post('/orders/pay', async () => {
          await SendReceiptJob.dispatch({})
          return ''
        }),
    })
    cleanup(close)

    await fetch(`${url}/orders/pay`, {
      method: 'POST',
      headers: { 'x-request-id': 'r'.repeat(5000) },
    })
    const job = await events.waitFor('job.finished')

    assert.deepEqual(job.fields['dispatched_by'], {
      event: 'http.request',
      request_id: 'r'.repeat(256),
    })
  })

  test('reads from a stored dispatcher only what it would have written ({$i})')
    .with([
      { stored: 'not json', dispatcher: undefined },
      { stored: 'null', dispatcher: undefined },
      { stored: '["req-42"]', dispatcher: undefined },
      { stored: '{"request_id":{"id":"req-42"},"event":7,"job_id":""}', dispatcher: undefined },
      {
        stored: `{"request_id":"req-42","role":"admin","span_id":"${'s'.repeat(5000)}"}`,
        dispatcher: { request_id: 'req-42', span_id: 's'.repeat(256) },
      },
    ])
    .run(async ({ assert, cleanup }, { stored, dispatcher }) => {
      const { events, close } = await createWideLogsApp({ jobs: [SendReceiptJob] })
      cleanup(close)
      onDispatch(cleanup, (traceContext) => {
        traceContext[STORED_KEY] = stored
      })

      await wideEvents.run('order.paid', {}, async () => {
        await SendReceiptJob.dispatch({})
      })
      const job = await events.waitFor('job.finished')

      assert.containsSubset(job.fields, { job: { status: 'completed' }, outcome: 'success' })
      assert.deepEqual(job.fields['dispatched_by'], dispatcher)
    })
})
