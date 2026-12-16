import test from 'node:test'
import assert from 'node:assert/strict'
import { installHistoryPagination } from '../data/build/dist/host/cli-adapters/history-pagination.js'

const query = { activate: true, assistantStream: true, maxMessages: 500, turnWindow: { minMessages: 50, minTurns: 2 } }
function fixture(size: number, groupSize = 1, native = false) {
  const records = Array.from({ length: size + 4 }, (_, seq) => ({
    type: 'event', event: {
      seq, type: seq === 0 ? 'turn/start' : native || seq > size ? 'assistant/message' : 'plugin:codingns/history-message',
      data: { group: String(Math.floor((seq - 1) / groupSize)) },
    },
  }))
  const snapshot = { type: 'snapshot', cursor: records.length - 1, records, hasMore: false, projections: {} }
  const delta = { type: 'event' }
  let closed = false
  class Web {
    async *follow(_q: unknown): AsyncGenerator<any> {
      try { yield snapshot; yield delta } finally { closed = true }
    }
  }
  class Reader {
    async events(q: { beforeSeq?: number }) {
      return q.beforeSeq === undefined ? snapshot : { ...snapshot, records: records.slice(0, q.beforeSeq) }
    }
  }
  const webController = new Web()
  const historyController = new Reader()
  const ctrl = { webController, historyController }
  return { ctrl, webController, historyController, snapshot, delta, closed: () => closed }
}

for (const [size, group] of [[0, 1], [50, 1], [51, 1], [330, 10], [3213, 100], [6769, 100], [6769, 1], [24507, 100]] as const) {
  test('round trip imported events: ' + size + ', group ' + group, async () => {
    const f = fixture(size, group)
    const dispose = installHistoryPagination(f.ctrl)!
    const it = f.webController.follow(query)
    let page = (await it.next()).value
    assert.equal(page.projections, f.snapshot.projections)
    assert.equal((await it.next()).value, f.delta)
    await it.return(undefined)
    assert(f.closed())
    let all = page.records
    if (size > 300) assert(all.length <= 152)
    while (page.hasMore) {
      const beforeSeq = all[0].event.seq
      page = await f.historyController.events({ ...query, beforeSeq })
      assert(page.records.length && page.records[0].event.seq < beforeSeq)
      assert.equal(page.cursor, f.snapshot.cursor)
      all = page.records.concat(all)
    }
    assert.deepEqual(all, f.snapshot.records)
    dispose()
  })
}

test('jump windows, unbounded reads, native events and repair', async () => {
  for (const native of [true, false]) {
    const f = fixture(900, 1, native)
    const dispose = installHistoryPagination(f.ctrl)!
    const jump = { ...query, beforeSeq: 800, turnWindow: { minTurns: 2, minMessages: 200 } }
    assert.equal((await f.historyController.events(jump)).records.length, native ? 800 : 200)
    assert.equal(await f.historyController.events({}), f.snapshot)
    for (const q of [{ ...query, throughSeq: 900 }, { ...query, activate: false }, { ...query, maxMessages: 100 }, {}]) {
      const it = f.webController.follow(q)
      assert.equal((await it.next()).value, f.snapshot)
      await it.return(undefined)
    }
    dispose()
  }
})

test('optional hooks, duplicate registration, rollback and disposal', () => {
  assert.equal(installHistoryPagination({}), undefined)
  const f = fixture(100)
  const { follow } = f.webController
  const { events } = f.historyController
  const dispose = installHistoryPagination(f.ctrl)!
  assert.equal(installHistoryPagination(f.ctrl), undefined)
  dispose()
  dispose()
  assert.equal(f.webController.follow, follow)
  assert.equal(f.historyController.events, events)
  Object.freeze(f.webController)
  assert.equal(installHistoryPagination(f.ctrl), undefined)
  assert(!Object.hasOwn(f.historyController, 'events'))
})
