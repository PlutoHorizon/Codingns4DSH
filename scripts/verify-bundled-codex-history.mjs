import { startTestHost } from './history-test-host.mjs'
import assert from 'node:assert/strict'
import { execFileSync, fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createWriteStream } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { CodexAppServerDriver } from '../data/build/dist/host/cli-adapters/codex-driver.js'
import { NativeHistoryReader } from '../data/build/dist/host/cli-adapters/native-history-reader.js'

const artifact = process.argv[2]
const root = await mkdtemp('/tmp/codingns-bundled-history-')
const hostApp = process.env.CODINGNS_VERIFY_APP || '/Applications/DeepSeek Harness.app/Contents'
const hostVersion = execFileSync('/usr/bin/plutil', ['-extract','CFBundleShortVersionString','raw','-o','-',join(hostApp,'Info.plist')], {encoding:'utf8'}).trim()
const resources = join(hostApp, 'Resources')
const installed = process.env.CODINGNS_VERIFY_MODULES || join(process.env.HOME, '.dsh/profiles/desktop/node_modules')
const profile = join(root, 'profile')
const plugin = join(profile, 'node_modules/@jingyi0605/dsh-more-agents')
const cwd = join(root, 'workspace')
const codexHome = join(root, 'codex')
const wanted = '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'
const markers = ['BUNDLED_HISTORY_ORIGINAL', 'BUNDLED_HISTORY_DSH_RESUME', 'BUNDLED_HISTORY_EXTERNAL_INCREMENT']
const requests = []
let child, log, report
const server = createServer(async (request, response) => {
  if (request.method !== 'POST' || request.url !== '/v1/responses') {
    response.writeHead(404).end()
    return
  }
  try {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    const current = requests.length
    const text = markers[current]
    if (!text) { response.writeHead(400).end(); return }
    requests.push({ path: request.url, containsPreviousReply: current === 0 || JSON.stringify(body.input).includes(markers[current - 1]) })
    const send = (type, fields) => response.write(`event: ${type}\ndata: ${JSON.stringify({type, ...fields})}\n\n`)
    const part = { type: 'output_text', text, annotations: [] }
    const item = { type: 'message', id: 'msg_' + randomUUID(), role: 'assistant', status: 'completed', content: [part] }
    const base = { id: 'resp_' + randomUUID(), object: 'response', created_at: Math.floor(Date.now() / 1000), model: body.model }
    const index = { output_index: 0, content_index: 0, item_id: item.id }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    send('response.created', { response: { ...base, status: 'in_progress', output: [] } })
    send('response.output_item.added', { output_index: 0, item: { ...item, content: [] } })
    send('response.content_part.added', { ...index, part: { ...part, text: '' } })
    send('response.output_text.delta', { ...index, delta: text })
    send('response.output_text.done', { ...index, text })
    send('response.content_part.done', { ...index, part })
    send('response.output_item.done', { output_index: 0, item })
    send('response.completed', { response: { ...base, status: 'completed', output: [item],
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 0 } } } })
    response.end()
  } catch (error) { response.destroy(error) }
})

try {
  await Promise.all([mkdir(profile), mkdir(cwd), mkdir(codexHome)])
  execFileSync('/bin/cp', ['-cR', installed, join(profile, 'node_modules')])
  if (artifact) {
    await rm(plugin, { recursive: true, force: true })
    await mkdir(plugin)
    execFileSync('/usr/bin/tar', ['-xzf', artifact, '--strip-components', '1', '-C', plugin])
  }
  const version = JSON.parse(await readFile(join(plugin, 'package.json'))).version
  await writeFile(join(profile, 'package.json'), JSON.stringify({ name: 'bundled-codex-history-check', private: true,
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@jingyi0605/dsh-more-agents'] } },
    dependencies: { '@jingyi0605/dsh-more-agents': version } }))
  await Promise.all(['cordis.yml', 'cordis.patch.yml'].map(file => writeFile(join(profile, file), '[]\n')))
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const modelOrigin = `http://127.0.0.1:${server.address().port}`
  await writeFile(join(codexHome, 'config.toml'), [
    'model = "gpt-5.2"', 'model_provider = "fixture"', '[model_providers.fixture]', 'name = "Loopback fixture"',
    `base_url = "${modelOrigin}/v1"`, 'wire_api = "responses"', 'env_key = "CODINGNS_FIXTURE_TOKEN"', 'supports_websockets = false',
    '[feedback]', 'enabled = false', `[projects.${JSON.stringify(await import('node:fs/promises').then(fs => fs.realpath(cwd)))}]`, 'trust_level = "trusted"',
  ].join('\n') + '\n')
  Object.assign(process.env, { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', SHELL: '/usr/bin/false',
    CODEX_HOME: codexHome, CODINGNS_FIXTURE_TOKEN: 'loopback-only' })

  async function externalTurn(index, originalId) {
    const driver = new CodexAppServerDriver({ codexHome })
    let id, text = '', finish
    try {
      const detection = await driver.detect()
      assert.equal(detection.command, wanted)
      for await (const event of driver.executeTurn({
        sessionId: randomUUID(), ...(originalId ? { providerSessionId: originalId } : {}),
        cwd, modelId: 'gpt-5.2', prompt: `External fixture ${index}. Reply with text only.`, messages: [],
        permission: { sandboxMode: 'read-only', approvalPolicy: 'ask' }, signal: AbortSignal.timeout(30000),
      })) {
        if (event.type === 'session-binding') id = event.providerSessionId
        if (event.type === 'text-delta') text += event.text
        if (event.type === 'text-snapshot') text = event.text
        assert.ok(!['tool-event', 'permission-request'].includes(event.type))
        if (event.type === 'finish') finish = event
      }
      assert.equal(finish?.reason, 'stop', JSON.stringify(finish))
      assert.ok(id)
      if (originalId) assert.equal(id, originalId)
      assert.match(text, new RegExp(markers[index]))
      return { id, binary: detection.command, cliVersion: detection.version }
    } finally { await driver.dispose() }
  }

  const seed = await externalTurn(0)
  const reader = new NativeHistoryReader({ codex: codexHome })
  let source = (await reader.discover('codex')).candidates.find(row => row.providerSessionId === seed.id)
  assert.ok(source)
  const useChain = process.env.CODINGNS_VERIFY_CHAIN === '1'
  if (useChain) {
    // Introduce a native reference boundary in the isolated rollout created by
    // the real CLI. The same CLI still owns resume and all subsequent writes.
    const contents = await readFile(source.file, 'utf8')
    const rows = contents.trimEnd().split('\n')
    const first = JSON.parse(rows[0])
    const leaf = join(dirname(source.file), `rollout-2026-11-20T00-00-00-${seed.id}_${randomUUID()}.jsonl`)
    const header = { ...first, payload: { ...first.payload, history_mode: 'paginated',
      history_base: { thread_id: seed.id, end_byte_offset: Buffer.byteLength(contents), end_ordinal_exclusive: rows.length } } }
    await writeFile(leaf, JSON.stringify(header) + '\n')
    const index = new DatabaseSync(join(codexHome, 'state_5.sqlite'))
    try { index.prepare("UPDATE threads SET rollout_path=?, history_mode='paginated' WHERE id=?").run(leaf,seed.id) }
    finally { index.close() }
    if (process.env.CODINGNS_VERIFY_ZSTD === '1') {
      const {zstdCompressSync} = await import('node:zlib')
      await writeFile(source.file+'.zst', zstdCompressSync(Buffer.from(contents)))
      await rm(source.file)
    }
    source = await reader.resolve(source)
    assert.equal(source.bases?.length, 1)
  }
  log = createWriteStream(join(root, 'host.log'), { mode: 0o600 })
  child = fork(join(resources, 'app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js'),
    ['app.asar/dsh', profile, 'runtime/primary-runtime', 'runtime/primary-runtime/dependencies/pnpm/bin/pnpm.mjs', 'runtime/bin']
      .map((item, index) => index === 1 ? item : join(resources, item)), {
      execPath: join(hostApp, 'MacOS/DeepSeek Harness'), execArgv: ['--expose-internals'],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: join(root, 'dsh'), CODINGNS4DSH_STATE_DIR: join(root, 'state'),
        DSH_TELEMETRY_MODE: 'DISABLED', DSH_CLIENT_VERSION: hostVersion, DSH_APP_VERSION: hostVersion },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    })
  const cookie = startTestHost(child)
  child.stdout.pipe(log)
  child.stderr.pipe(log)
  const ready = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(Error('Host readiness timed out')), 30000)
    child.on('message', message => { if (message.type === 'ready') { clearTimeout(timeout); resolve(message) } })
    child.once('exit', code => { clearTimeout(timeout); reject(Error('Host exited ' + code)) })
  })
  const url = new URL(ready.url)
  async function rpc(path, payload) {
    const response = await fetch(new URL(path, url.origin), { method: 'POST',
      headers: { cookie, origin: url.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: randomUUID(), method: path.split('/').slice(2).join('/'), payload }),
      signal: AbortSignal.timeout(15000) })
    assert.ok(response.ok, path + ' ' + response.status)
    const { result } = await response.json()
    assert.ok(result?.ok, path + ' ' + JSON.stringify(result?.error))
    return result.value
  }
  const cli = (action, payload) => rpc('/codingns/cli/' + action, payload)
  const session = (action, request) => rpc('/api/session/' + action, { args: { request } })
  async function waitFor(check, reason) {
    const deadline = Date.now() + 30000
    do {
      const current = await check()
      if (current) return current
      await delay(100)
    } while (Date.now() < deadline)
    throw Error(reason)
  }
  const catalog = await cli('catalog/refresh', { adapterId: 'codex' })
  assert.ok(JSON.stringify(catalog).includes(wanted), 'Desktop Host did not select the app CLI')
  const found = (await cli('history/discover', { adapterId: 'codex', cursor: 0 })).sessions.find(row => row.providerSessionId === seed.id)
  assert.ok(found)
  async function sync() {
    const initial = await cli('history/start', { key: found.key })
    return waitFor(async () => {
      const job = await cli('history/job', {})
      assert.equal(job.id, initial.id)
      if (job.state === 'running') return false
      assert.equal(job.state, 'complete', JSON.stringify(job))
      return job
    }, 'History sync timed out')
  }
  const first = await sync()
  const sessionId = first.result.sessionId
  assert.ok(first.imported >= 2)
  assert.equal(first.result.offset, (await reader.snapshot(source)).size)
  const events = async () => (await session('events', { address: { kind: 'session', sessionId }, maxMessages: 1000 }))
    .records.filter(row => row.type === 'event').map(row => row.event)
  const history = (rows, marker) => rows.filter(row => row.type === 'plugin:codingns/history-message' && JSON.stringify(row.data).includes(marker))
  const importedRows = await events()
  assert.equal(history(importedRows, markers[0]).length, 1)
  assert.ok(!importedRows.some(row => ['step/start', 'tool/call'].includes(row.type)))
  assert.equal((await cli('session/get', { sessionId })).providerSessionId, seed.id)
  await cli('session/set', { sessionId, adapterId: 'codex', nativeApprovalMode: 'manual' })
  await session('prompt', { sessionId, requestId: randomUUID(), mode: 'queue', content: [{ type: 'text', text: 'DSH fixture continuation.' }] })
  await waitFor(async () => {
    const status = await cli('history/status', { sessionId })
    return !status.dirty && status.offset > first.result.offset
  }, 'DSH resume did not advance the import checkpoint')
  assert.ok((await events()).some(row => row.type === 'assistant/message' && JSON.stringify(row.data).includes(markers[1])))
  assert.equal((await cli('session/get', { sessionId })).providerSessionId, seed.id)
  assert.equal((await sync()).imported, 0)
  assert.equal(history(await events(), markers[1]).length, 0)
  await externalTurn(2, seed.id)
  assert.equal(history(await events(), markers[2]).length, 0)
  const increment = await sync()
  assert.equal(increment.result.sessionId, sessionId)
  assert.ok(increment.imported >= 2)
  assert.equal(history(await events(), markers[2]).length, 1)
  assert.equal((await sync()).imported, 0)
  assert.deepEqual(requests.map(r => r.containsPreviousReply), [true, true, true])
  report = { version, profile: artifact ? 'packaged artifact' : process.env.CODINGNS_VERIFY_MODULES ? 'staged Desktop packages' : 'copy of installed Desktop packages', ...seed,
    originalImported: first.imported, realNativeResume: true, sameId: true, deduplicatedDshTurn: true,
    incrementalImported: increment.imported, repeatImported: 0, requests, usedLoopbackModel: true, referenceChain: useChain, compressedBase: process.env.CODINGNS_VERIFY_ZSTD === '1' }
  delete report.id
  await writeFile(new URL(useChain ? '../verification-bundled-codex-history-chain.json' : '../verification-bundled-codex-history.json', import.meta.url), JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify(report))
} finally {
  if (child?.connected) { child.send({ type: 'shutdown' }); await once(child, 'exit') }
  log?.end()
  server.closeAllConnections()
  server.close()
  if (report) await rm(root, { recursive: true, force: true })
  else console.error('Failed fixture retained at', root)
}
