/** Compatibility adapter for DSH 0.3 session windows. No storage or transport changes. */
const history = 'plugin:codingns/history-message'
const installed = Symbol.for('codingns.history.pagination.v1')

interface Request {
  activate?: boolean
  assistantStream?: boolean
  beforeSeq?: number
  throughSeq?: number
  maxMessages?: number
  turnWindow?: { minMessages?: number; minTurns?: number }
}
interface Page {
  type?: string
  hasMore?: boolean
  records?: readonly { event?: { type?: string; seq?: number; data?: { group?: string } } }[]
}

// Only intercept known UI windows. Exports and gap repairs require unabridged reads.
function budget(q: Request) {
  const n = q?.turnWindow?.minMessages
  return q?.maxMessages === 500 && q.turnWindow?.minTurns === 2 && (n === 50 || n === 200) ? n : 0
}

function windowPage(page: Page, limit: number): Page {
  const records = page?.records
  if (!limit || !Array.isArray(records) || records.length <= limit) return page
  let remaining = limit
  for (let i = records.length - 1; i > 0; i--) {
    const event = records[i]?.event
    if (event?.type !== history || --remaining > 0) continue
    // Preserve the boundary group (up to 100 records), even on a jump.
    const group = event.data?.group
    const floor = Math.max(0, i - 99)
    while (i > floor && typeof group === 'string' && records[i - 1]?.event?.type === history
      && records[i - 1]?.event?.data?.group === group) i--
    const prev = records[i - 1]?.event
    if (prev?.type !== history || !Number.isSafeInteger(prev.seq) || prev.seq + 1 !== records[i]?.event?.seq) return page
    return { ...page, records: records.slice(i), hasMore: true }
  }
  return page
}

interface Controller {
  webController?: { follow?: (q: Request, ...args: unknown[]) => AsyncIterable<Page> }
  historyController?: { events?: (q: Request, ...args: unknown[]) => Promise<Page> }
}

/** Optional internal DSH hooks. Restore both descriptors on partial installation or unload. */
export function installHistoryPagination(controller: unknown): (() => void) | undefined {
  const ctrl = controller as Controller | undefined
  const web = ctrl?.webController
  const reader = ctrl?.historyController
  const follow = web?.follow
  const events = reader?.events
  if (!web || !reader || typeof follow !== 'function' || typeof events !== 'function'
    || installed in follow || installed in events) return
  let active = true
  async function* stream(this: unknown, q: Request, ...args: unknown[]) {
    const n = q?.activate && q.assistantStream && q.beforeSeq === undefined && q.throughSeq === undefined ? budget(q) : 0
    for await (const frame of follow!.call(this, q, ...args)) {
      yield active && n && frame?.type === 'snapshot' ? windowPage(frame, n) : frame
    }
  }
  async function earlier(this: unknown, q: Request, ...args: unknown[]) {
    const page = await events!.call(this, q, ...args)
    return active && Number.isSafeInteger(q?.beforeSeq) ? windowPage(page, budget(q)) : page
  }
  const restores: (() => void)[] = []
  function replace(target: object, key: string, value: object) {
    const original = Object.getOwnPropertyDescriptor(target, key)
    Object.defineProperty(value, installed, { value: true })
    Object.defineProperty(target, key, { value, configurable: true, writable: true })
    restores.push(() => {
      if (Object.getOwnPropertyDescriptor(target, key)?.value !== value) return
      if (original) Object.defineProperty(target, key, original)
      else Reflect.deleteProperty(target, key)
    })
  }
  function dispose() {
    active = false
    for (const restore of restores.splice(0).reverse()) restore()
  }
  try {
    replace(reader, 'events', earlier)
    replace(web, 'follow', stream)
    return dispose
  } catch {
    dispose()
    return undefined
  }
}
