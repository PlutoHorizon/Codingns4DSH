import type { CodingNsNativeCompactionEvent as Event } from '../native-session-bridge.js'

/**
 * One projection per provider stream or maintenance call. An aborted consumer
 * can abandon an async iterator at ANY yield, including between summary and
 * end. Never leave a durable transaction open across that boundary.
 */
export class CompactionProjection {
  private pending?: { start: Event; summary?: Event }
  private closed = false

  close() {
    this.closed = true
    delete this.pending
  }

  push(event: Event, write: (part: Event) => boolean | undefined) {
    if (this.closed) return
    if (event.phase === 'start') {
      if (!this.pending || this.pending.start.compactionId !== event.compactionId) {
        this.pending = { start: event }
      }
      return
    }
    const pending = this.pending
    if (!pending || (event.compactionId !== undefined && event.compactionId !== pending.start.compactionId)) return
    if (event.phase === 'summary') {
      if (event.summary?.trim()) pending.summary = event
      return
    }
    if (event.phase !== 'end') return
    delete this.pending
    // No await or generator yield between native start and end. Even if the
    // summary observer fails, give the bridge a chance to close the transaction.
    if (!write(pending.start)) return
    try {
      if (pending.summary) write(pending.summary)
    } finally {
      write(event)
    }
  }
}
