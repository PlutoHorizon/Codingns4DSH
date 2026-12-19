import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFile, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compactBlock, verifyHandoff } from '../data/build/dist/host/cli-adapters/codex-handoff.js'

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
  await assert.rejects(run(fresh + '{'), /尚未写完/)
  await assert.rejects(compactBlock(path, async () => {
    assert.fail('aborted call must not reach compaction')
  }, AbortSignal.abort()), { name: 'AbortError' })
})

test('verify the exact stored item, never a substring or another thread', async t => {
  const root = await mkdtemp(join(tmpdir(), 'handoff-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'child.jsonl')
  const header = JSON.stringify({type:'session_meta',payload:{id:'child'}})+'\n'
  const body = JSON.stringify({type:'response_item',payload:item})+'\n'
  const verify = async (data:string) => {
    await writeFile(file, data)
    return verifyHandoff(root, file, 'child', item, new AbortController().signal)
  }
  await verify(header+body)
  for (const data of [header+body.trim(),header+body+body,header.replace('child','other')+body,
    header+body.replace('compaction','message'),header+body.replace('synthetic','synthetic-more')])
    await assert.rejects(verify(data))
})
