import { withHistoryFiles } from '../data/build/dist/host/cli-adapters/history-files.js'
import { startTestHost } from './history-test-host.mjs'
import assert from 'node:assert/strict'
import { execFileSync, fork } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createWriteStream } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, truncate, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { homedir } from 'node:os'
import { NativeHistoryReader, readLines } from '../data/build/dist/host/cli-adapters/native-history-reader.js'
import { historyMessageId } from '../data/build/dist/host/cli-adapters/history-native-projection.js'

const id = process.argv[2]
assert.match(id ?? '', /^[a-f0-9-]{36}$/)
const useLive = process.argv[3] === '--live'
const artifact = useLive ? undefined : process.argv[3]
const interrupted = process.env.CODINGNS_CHECK_INTERRUPTED === '1'
const home = homedir(), desktop = join(home, '.dsh/profiles/desktop')
const dshOriginal = join(home, '.dsh'), codexOriginal = await realpath(join(home, '.codex'))
const stateOriginal = join(home, '.config/codingns4dsh')
if (useLive) {
  const processes = execFileSync('/bin/ps', ['-axo', 'comm='], { encoding: 'utf8' })
  assert.ok(!processes.split('\n').some(row => row.trim() === '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness'),
    'Close the DSH App before opening its real profile')
}

const root = await realpath(await mkdtemp('/tmp/codingns-chain-migration-'))
const codexHome = useLive ? codexOriginal : join(root, 'codex')
const dshHome = useLive ? dshOriginal : join(root, 'dsh')
const stateHome = useLive ? stateOriginal : join(root, 'state')
const profile = useLive ? desktop : join(root, 'profile')
const ledgerOriginal = join(stateOriginal, 'history-import/index.sqlite')
const db = new DatabaseSync(ledgerOriginal, { readOnly: true })
const saved = db.prepare("SELECT * FROM sources WHERE json_extract(source,'$.providerSessionId')=?").get(id)
assert.ok(saved?.target)
assert.equal(saved.dirty, interrupted ? 1 : 0)
const previous = JSON.parse(saved.source)
const sourceReader = new NativeHistoryReader({ codex: codexOriginal })
const canonical = await sourceReader.resolve(previous)
assert.ok(canonical.bases?.length)
const reader = new NativeHistoryReader({ codex: codexHome })
let testSource = canonical
let snapshot
const expected = new Map()
if (!useLive) {
  assert.ok(artifact, 'Provide a packaged archive for clone verification')
  const clonePath = path => join(codexHome, relative(codexOriginal, path))
  for (const file of new Set([previous.file, canonical.file, ...canonical.bases.map(part => part.file)])) {
    if (file === previous.file && canonical.file === file+'.zst' && !await stat(file).catch(()=>null)) continue
    await mkdir(dirname(clonePath(file)), { recursive: true, mode: 0o700 })
    execFileSync('/bin/cp',['-c',file,clonePath(file)])
  }
  testSource = { ...canonical, root: codexHome, file: clonePath(canonical.file), bases: canonical.bases.map(part => ({ ...part, file: clonePath(part.file) })) }
  if (interrupted) {
    // The native source is active. Use only a completed turn boundary from
    // the frozen copy so recovery is never tried on data still being written.
    let cursor = saved.offset, terminal = 0
    const openTurns = new Set()
    while (true) {
      const batch = await readLines(testSource.file,cursor)
      for (const line of batch.lines) {
        if (line.value.type !== 'event_msg') continue
        const { type, turn_id: turnId } = line.value.payload
        if (type === 'task_started') openTurns.add(turnId)
        if (type === 'task_complete' || type === 'turn_aborted') {
          openTurns.delete(turnId)
          if(!openTurns.size) terminal=line.end
        }
      }
      if (batch.offset === cursor || batch.offset === batch.size) break
      cursor = batch.offset
    }
    assert.ok(terminal > saved.offset, 'No completed external turn in the snapshot')
    await truncate(testSource.file, terminal)
  }
  const codexIndex = new DatabaseSync(join(codexHome, 'state_5.sqlite'))
  try {
    codexIndex.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, rollout_path TEXT)')
    codexIndex.prepare('INSERT INTO threads VALUES(?,?)').run(id, clonePath(canonical.file).replace(/\.zst$/, ''))
  } finally { codexIndex.close() }
  const ledgerPath = join(stateHome, 'history-import/index.sqlite')
  await mkdir(dirname(ledgerPath), { recursive: true, mode: 0o700 })
  const ledger = new DatabaseSync(ledgerPath)
  try {
    for (const { sql } of db.prepare("SELECT sql FROM sqlite_master WHERE name IN ('sources','messages')").all()) ledger.exec(sql)
    const info = await stat(clonePath(previous.file)).catch(()=>null)
    const source = { ...previous, root: codexHome, file: clonePath(previous.file) }
    if (source.bases) source.bases = source.bases.map(part => ({ ...part, file: clonePath(part.file) }))
    const cols = Object.keys(saved)
    const row = { ...saved, source: JSON.stringify(source),
      identity: !info ? saved.identity : source.bases?.length ? (await new NativeHistoryReader({ codex: codexHome }).snapshot(source)).identity : `${info.dev}:${info.ino}` }
    ledger.prepare(`INSERT INTO sources(${cols.join(',')}) VALUES(${cols.map(() => '?').join(',')})`).run(...cols.map(col => row[col]))
    for (const message of db.prepare('SELECT * FROM messages WHERE source=?').iterate(saved.key)) {
      ledger.prepare('INSERT INTO messages VALUES(?,?,?)').run(message.source, message.id, message.hash)
    }
  } finally { ledger.close() }
  const sessions = join(dshOriginal, 'sessions')
  let found
  for (const dir of await readdir(sessions)) {
    const path = join(sessions, dir, saved.target, 'session.v4.jsonl.zstd')
    if (await stat(path).catch(() => null)) { found = path; break }
  }
  assert.ok(found)
  const dest = join(dshHome, relative(dshOriginal, found))
  await mkdir(dirname(dest), { recursive: true, mode: 0o700 })
  await copyFile(found, dest)
  await mkdir(join(dshHome, 'storages'), { recursive: true })
  await copyFile(join(dshOriginal, 'storages/workspace.json'), join(dshHome, 'storages/workspace.json'))
  await mkdir(profile)
  execFileSync('/bin/cp', ['-cR', process.env.CODINGNS_VERIFY_MODULES || join(desktop, 'node_modules'), join(profile, 'node_modules')])
  const plugin = join(profile, 'node_modules/@jingyi0605/dsh-more-agents')
  await rm(plugin, { recursive: true, force: true })
  await mkdir(plugin)
  execFileSync('/usr/bin/tar', ['-xzf', artifact, '--strip-components', '1', '-C', plugin])
  await writeFile(join(profile, 'package.json'), JSON.stringify({name:'chain-clone',private:true,dsh:{profile:{
    bundles:['@deepseek-ai/dsh-base','@deepseek-ai/dsh-web-app','@jingyi0605/dsh-more-agents',...(interrupted?['@deepseek-ai/dsh-experimental-auto-review']:[])]}}}))
  await Promise.all(['cordis.yml','cordis.patch.yml'].map(file=>writeFile(join(profile,file),'[]\n')))
}
db.close()
if (interrupted && !previous.bases?.length && testSource.bases?.length) testSource.legacyOffsetsAt = testSource.file
await withHistoryFiles(async()=>{
snapshot = await reader.snapshot(testSource)
for (let offset = 0; offset < snapshot.size;) {
  const page = await reader.page(testSource, offset, undefined, snapshot)
  assert.ok(page.offset > offset)
  for (const message of page.messages) expected.set(historyMessageId(saved.key, message.id),message)
  offset = page.offset
}
})
const version = JSON.parse(await readFile(join(profile,'node_modules/@jingyi0605/dsh-more-agents/package.json'))).version
assert.equal(version, JSON.parse(await readFile(new URL('../package.json',import.meta.url))).version)
console.log('Migration profile:', useLive ? 'actual desktop' : 'isolated copy', root)
const app = process.env.CODINGNS_VERIFY_APP || '/Applications/DeepSeek Harness.app/Contents', resources = join(app, 'Resources')
const child = fork(join(resources,'app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/index.js'),
  [join(resources,'app.asar/dsh'),profile,join(resources,'runtime/primary-runtime'),join(resources,'runtime/primary-runtime/dependencies/pnpm/bin/pnpm.mjs'),join(resources,'runtime/bin')],
  { execPath:join(app,'MacOS/DeepSeek Harness'),execArgv:['--expose-internals'],env:{...process.env,
    ELECTRON_RUN_AS_NODE:'1',DSH_HOME:dshHome,CODEX_HOME:codexHome,CODINGNS4DSH_STATE_DIR:stateHome,
    DSH_TELEMETRY_MODE:'DISABLED',DSH_CLIENT_VERSION:'0.3.0-rc.1',DSH_APP_VERSION:'0.3.0-rc.1'},stdio:['ignore','pipe','pipe','ipc'] })
const log = createWriteStream(join(root, 'host.log'), {mode:0o600})
const cookie = startTestHost(child)
  child.stdout.pipe(log);child.stderr.pipe(log)
let ok = false
try {
  const ready = await new Promise((resolve,reject)=>{
    const deadline=setTimeout(()=>reject(Error('DSH Host initialization timed out')),30000)
    child.on('message', message=>{if(message.type==='ready'){clearTimeout(deadline);resolve(message)}})
    child.once('exit', code=>{clearTimeout(deadline);reject(Error('DSH Host exited '+code))})
  })
  const url = new URL(ready.url)
  async function rpc(prefix,method,payload){
    const res=await fetch(url.origin+'/'+prefix+'/'+method,{method:'POST',headers:{cookie,origin:url.origin,'content-type':'application/json'},
      body:JSON.stringify({type:'client-request',rpcId:randomUUID(),method,payload}),signal:AbortSignal.timeout(15000)})
    assert.ok(res.ok, method+' '+res.status)
    const {result}=await res.json();assert.ok(result?.ok,method+' '+JSON.stringify(result?.error))
    return result.value
  }
  const cli=(action,payload)=>rpc('codingns','cli/'+action,payload)
  const events=async()=>(await rpc('api','session/events',{args:{request:{address:{kind:'session',sessionId:saved.target},maxMessages:10000}}})).records
    .flatMap(row=>row.type==='event'?[row.event]:[])
  async function sync(){
    const job=await cli('history/start',{key:saved.key})
    for (let n=0;n<900;n++) {
      const current=await cli('history/job',{})
      assert.equal(current.id,job.id)
      if(current.state!=='running'){assert.equal(current.state,'complete',JSON.stringify(current));return current}
      await delay(100)
    }
    throw Error('Sync job timed out')
  }
  const old = await events()
  const before = old.filter(event=>event.type==='plugin:codingns/history-message').map(event=>event.data.id)
  const synced=await sync()
  assert.equal(synced.result.sessionId,saved.target)
  assert.equal(synced.result.offset,snapshot.size)
  const target=await cli('session/get',{sessionId:saved.target})
  assert.equal(target.adapterId,'codex')
  assert.equal(target.providerSessionId,id)
  assert.equal(basename(target.rawStoreRef),basename(canonical.file))
  const after=await events(), ids=after.filter(event=>event.type==='plugin:codingns/history-message').map(event=>event.data.id)
  const unique=new Set(ids)
  assert.equal(unique.size,ids.length)
  assert.ok(before.every(id=>unique.has(id)))
  const missing = [...expected].filter(([id])=>!unique.has(id)).map(([,message])=>message)
  if (interrupted) {
    assert.equal(missing.length,1,'Expected exactly the aliased retry to be omitted')
    const failedUser = old.findLast(event=>event.type==='user/message'&&event.data.source?.kind==='user')
    assert.equal(missing[0].role,'user')
    assert.ok(missing[0].text.trim()===failedUser.data.content.map(part=>part.text).join('\n\n').trim(),'The omitted record must match the failed prompt')
    const status=await cli('history/status',{sessionId:saved.target})
    assert.equal(status.dirty,0)
  }else assert.equal(missing.length,0)

  assert.equal(after.filter(event=>['step/start','tool/call'].includes(event.type)).length,old.filter(event=>['step/start','tool/call'].includes(event.type)).length)
  assert.equal((await sync()).imported,0)
  const report={version,mode:useLive?'actual desktop':'isolated copy',sessionId:saved.target,providerSessionId:id,
    bytes:snapshot.size,expectedCanonicalHistory:expected.size,before:before.length,after:ids.length,added:synced.imported,repeatAdded:0,aliasedRetry:missing.length}
  await writeFile(new URL(interrupted ? '../verification-codex-interrupted-recovery.json' : useLive?'../verification-codex-rollout-chain-installed.json':'../verification-codex-rollout-chain-clone.json',import.meta.url),JSON.stringify(report,null,2)+'\n')
  console.log(JSON.stringify(report))
  ok=true
} finally {
  if(child.connected){child.send({type:'shutdown'});await once(child,'exit')}
  log.end()
  if(ok)await rm(root,{recursive:true,force:true})
}
