import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compactBlock } from '../data/build/dist/host/cli-adapters/codex-handoff.js'

const item = { type: 'compaction', encrypted_content: 'synthetic' }
const record = (...items: unknown[]) =>
  JSON.stringify({ type: 'compacted', payload: { replacement_history: items } }) + '\n'

test('Codex handoff selects only the fresh block and never replays user or tool records', async t => {
  const root = await mkdtemp(join(tmpdir(), 'handoff-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, 'rollout.jsonl')
  await writeFile(path, record({ ...item, encrypted_content: 'old' }))
  const run = (data: string, compacted = true) => compactBlock(path, async () => {
    await appendFile(path, data)
    return { compacted }
  }, new AbortController().signal)
  const fresh = record({ type: 'message', role: 'user' }, { type: 'function_call' }, item)
  assert.deepEqual(await run(fresh), item)
  await assert.rejects(run('', false), /未完成/)
  await assert.rejects(run(''), /增量/)
  await assert.rejects(run(record()), /唯一/)
  await assert.rejects(run(record(item, item)), /唯一/)
  await assert.rejects(run(fresh + '{"type":"response_item"}\n'), /新活动/)
  await assert.rejects(run(fresh + '{"type":"event_msg","payload":{"type":"task_started"}}\n'), /新活动/)
  await assert.rejects(run(fresh + '{'), SyntaxError)
  await assert.rejects(compactBlock(path, async () => {
    assert.fail('aborted call must not reach compaction')
  }, AbortSignal.abort()), { name: 'AbortError' })
})
