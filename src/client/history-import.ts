import { createElement as h, Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { dshSettingsButtonStyle } from './theme.js'
import { DshButton, DshModal } from '../dsh-capabilities/client/primitives-adapter.js'
import type { CodingNsTranslator } from './locale.js'
import {historyWorkspaces,historyWarnings} from './history-workspaces.js'
import {historyTime} from './history-conversation.js'
import {historyTitle} from '../shared/contracts/history-display.js'
import { callCliRpc } from './cli-catalog.js'
import type { CodingNsRpcClient } from './features/types.js'
import type { HistoryAgent, HistoryCandidate, HistorySyncJob } from '../shared/contracts/history-import.js'
import type { CodingNsCliSessionConfig } from '../shared/contracts/cli-adapter.js'

/** Source-first, bounded import. The Host creates or reuses the matching native conversation. */
export function HistoryImportControl(props: { t: CodingNsTranslator; rpc: CodingNsRpcClient; enabled: boolean; onBound(sessionId: string, config: CodingNsCliSessionConfig): void }) {
  const t = props.t
  const [mode,setMode] = useState<'discover'|'imported'>('discover')
  const [jobId,setJobId] = useState('')
  const boundJob = useRef('')
  const [warnings,setWarnings] = useState<string[]>([])
  const [scanned,setScanned] = useState(false)
  const [filter,setFilter] = useState('')
  const [open, setOpen] = useState(false), [agent,setAgent] = useState<HistoryAgent>('codex')
  const [rows,setRows] = useState<HistoryCandidate[]>([])
  const [busy,setBusy] = useState(false), [notice,setNotice] = useState('')
  const [syncing,setSyncing] = useState(false)
  const [stopping,setStopping] = useState(false)
  const life = useRef(new AbortController())
  const inFlight = useRef(false)
  useEffect(() => { const abort = new AbortController(); life.current = abort; return () => abort.abort() },[])
  async function task(fn: (signal: AbortSignal) => Promise<void>) {
    if (inFlight.current || !props.enabled) return
    inFlight.current=true
    const signal=life.current.signal;setBusy(true);setNotice('')
    try { await fn(signal) } catch(e) { if (!signal.aborted) setNotice(e instanceof Error?e.message:String(e)) }
    finally { inFlight.current=false; if (!signal.aborted) setBusy(false) }
  }
  const [workspace,setWorkspace] = useState('')
  const [scope,setScope] = useState('primary')
  const [status,setStatus] = useState('all')
  const [limit,setLimit] = useState(40)
  const [refresh,setRefresh] = useState(0)
  const [scanning,setScanning] = useState(false)
  const scan = useRef<AbortController | null>(null)
  const list = useRef<HTMLDivElement>(null)
  const [scanError,setScanError] = useState('')
  useEffect(()=>{
    if (!open) return
    const controller=new AbortController()
    scan.current=controller
    const signal=controller.signal
    setRows([]);setScanned(false);setWarnings([]);setScanning(true);setScanError('')
    setWorkspace('');setStatus('all')
    async function load(){
      const collected=new Map<string,HistoryCandidate>()
      let cursor:number|null=0
      while(cursor!==null && !signal.aborted){
        const result: {sessions:HistoryCandidate[];next:number|null;errors:string[]} = await callCliRpc(props.rpc,
          mode==='imported'?'history/imported':'history/discover',{adapterId:agent,cursor,primary:scope==='primary'},signal)
        if(signal.aborted)return
        for(const row of result.sessions) if(!collected.has(row.key)) collected.set(row.key,row)
        setRows([...collected.values()]);setScanned(true)
        setWarnings(old=>[...old,...result.errors].slice(0,100))
        if(result.next!==null && (result.next<=cursor || collected.size>=10000))throw Error(t('historyImport.scanLimit'))
        cursor=result.next
      }
    }
    void load().catch(e=>{if(!signal.aborted)setScanError(String(e))}).finally(()=>{if(scan.current===controller)setScanning(false)})
    return ()=>{controller.abort();scan.current=null}
  },[open,mode,agent,scope,refresh,props.rpc])
  useEffect(()=>{setLimit(40);list.current?.scrollTo(0,0)},[workspace,filter,status,agent,scope,refresh])
  function show(view:'discover'|'imported'){
    if(!syncing)setJobId('');setScope('primary');setMode(view);setNotice('');setFilter('');setRows([]);setWarnings([]);setOpen(true)
  }
  async function acceptJob(job: HistorySyncJob|null,signal: AbortSignal) {
    if(!job||signal.aborted||job.state!=='running' && job.id!==jobId && !inFlight.current)return
    setJobId(job.id);setSyncing(job.state==='running')
    if(job.state!=='running')setStopping(false)
    if(job.result){
      const r=job.result
      setRows(current=>current.map(row=>row.key===job.key?{...row,targetSessionId:r.sessionId,complete:r.complete}:row))
      setNotice(t('historyImport.progress',{count:job.imported,offset:r.offset,total:r.sourceBytes,state:job.state==='complete'?t('historyImport.complete'):t('historyImport.autoContinue')}))
      if(boundJob.current!==job.id){
        const config=await callCliRpc<CodingNsCliSessionConfig>(props.rpc,'session/get',{sessionId:r.sessionId},signal)
        if(!signal.aborted){props.onBound(r.sessionId,config);boundJob.current=job.id}
      }
    }
    if(job.state==='failed')setNotice(t('historyImport.failed',{message:job.error??''}))
    else if(job.state==='waiting'||job.state==='paused')setNotice(t(job.state==='waiting'?'historyImport.waiting':'historyImport.paused'))
  }
  // Poll a Host-owned job. Unmounting only stops observation, never the import.
  useEffect(()=>{
    if(!open)return
    const controller=new AbortController();let timer:ReturnType<typeof setTimeout>|undefined
    const poll=async()=>{
      try{await acceptJob(await callCliRpc<HistorySyncJob|null>(props.rpc,'history/job',{},controller.signal),controller.signal)}catch(error){if(!controller.signal.aborted)setNotice(error instanceof Error?error.message:String(error))}
      if(!controller.signal.aborted && syncing)timer=setTimeout(()=>void poll(),1000)
    }
    void poll()
    return()=>{controller.abort();if(timer)clearTimeout(timer)}
  },[open,props.rpc,syncing,jobId])
  const compactNew = (row: HistoryCandidate) => {
    if (!row.targetSessionId || !window.confirm(t('historyImport.confirmCompact'))) return
    return task(async signal => {
      setNotice(t('historyImport.compacting'))
      const result = await callCliRpc<{sessionId: string}>(props.rpc, 'history/compact-new',
        { key: row.key, sessionId: row.targetSessionId }, signal)
      const config = await callCliRpc<CodingNsCliSessionConfig>(props.rpc, 'session/get', {sessionId: result.sessionId}, signal)
      if (!signal.aborted) {
        props.onBound(result.sessionId, config)
        setNotice(t('historyImport.compacted', { id: result.sessionId }))
        setRefresh(n => n + 1)
      }
    })
  }
  const sync=(row:HistoryCandidate)=>task(async signal=>{
    const workspaceRoots=row.targetSessionId ? undefined : row.workspaceRoots
    if(workspaceRoots && !window.confirm(t('historyImport.confirmRoots')+'\n\n'+workspaceRoots.join('\n')))return
    setStopping(false)
    const job=await callCliRpc<HistorySyncJob>(props.rpc,'history/start',{key:row.key,workspaceRoots},signal)
    await acceptJob(job,signal)
  })
  const pauseJob=()=>task(async signal=>{
    setStopping(true)
    await callCliRpc(props.rpc,'history/pause',{id:jobId},signal)
  })
  const [hits,setHits]=useState<Set<string>>()
  const query=filter.trim()
  useEffect(()=>{
    setHits(undefined)
    if(!open || !query || query.length>512 || scanning || !rows.some(row=>row.targetSessionId))return
    const controller=new AbortController()
    const timer=setTimeout(()=>{
      void callCliRpc<string[]>(props.rpc,'history/search',{query},controller.signal)
        .then(ids=>{if(!controller.signal.aborted)setHits(new Set(ids))})
        .catch(()=>{}) // Metadata search remains available without the optional DSH index.
    },300)
    return ()=>{clearTimeout(timer);controller.abort()}
  },[open,query,props.rpc,scanning,rows])
  const workspaces=useMemo(()=>historyWorkspaces(rows),[rows])
  const groups=useMemo(()=>historyWorkspaces(rows.filter(row=>status==='all'||(status==='imported'?!!row.targetSessionId:status==='blocked'?!!row.unavailable:!row.targetSessionId && !row.unavailable)),filter,hits),[rows,status,filter,hits])
  const counts=new Map(groups.map(g=>[g.id,g.rows.length]))
  const matches=groups.flatMap(group=>group.rows).sort((a,b)=>b.modifiedAt-a.modifiedAt||a.key.localeCompare(b.key))
  const visible=workspace ? groups.find(g=>g.id===workspace)?.rows??[] : matches
  const warningGroups=historyWarnings(warnings)
  const label=(row:HistoryCandidate)=>row.title!==row.providerSessionId && historyTitle(row.title) ? row.title : t('historyImport.untitled')
  const option=(value:string,title:string)=>h('option',{key:value,value},title)
  const choose=(id:string,title:string,n:number,path=id)=>h('button',{key:id,type:'button',title:path||title,'aria-pressed':workspace===id,onClick:()=>setWorkspace(id)},
    h('span',null,title,path&&h('small',{dir:'rtl'},h('bdi',null,path))),h('span',null,n))
  const action = (view: 'discover' | 'imported', label: string, title: string) =>
    h('button', {
      type: 'button', disabled: !props.enabled, title,
      'aria-haspopup': 'dialog', 'aria-expanded': open && mode === view,
      style: { ...dshSettingsButtonStyle, opacity: props.enabled ? 1 : 0.5,
        cursor: props.enabled ? 'pointer' : 'default' },
      onClick: () => show(view),
    }, label)
  return h(Fragment,null,
    action('discover', t('historyImport.open'), t('historyImport.title')),
    action('imported', t('historyImport.syncAction'), t('historyImport.syncImported')),
    open&&h(DshModal,{open:true,className:'cn-history-picker',title:(mode==='imported' ? t('historyImport.syncImported') : t('historyImport.title')),closeLabel:t('historyImport.close'),onClose:()=>setOpen(false)},
      h('style',null,pickerStyles),
      h('div',{className:'cn-h-tools'},
        mode==='discover'&&h('select',{'aria-label':'Agent',value:agent,disabled:syncing||busy,onChange:e=>setAgent((e.currentTarget as HTMLSelectElement).value as HistoryAgent)},option('codex','Codex'),option('claude-code','Claude Code'),option('antigravity','Antigravity (agy)')),
        h('input',{type:'search','data-modal-autofocus':'',value:filter,placeholder:t('historyImport.search'),'aria-label':t('historyImport.search'),onChange:e=>{setFilter(e.currentTarget.value)}}),
        mode==='discover'&&h('select',{'aria-label':t('historyImport.status'),value:status,onChange:e=>{setStatus((e.currentTarget as HTMLSelectElement).value);setWorkspace('')}},option('all',t('historyImport.anyStatus')),option('new',t('historyImport.notYet')),option('imported',t('historyImport.imported')),option('blocked',t('historyImport.blocked'))),
        h(DshButton,{disabled:busy||syncing,onClick:()=>scanning?scan.current?.abort():setRefresh(n=>n+1)},(scanning ? t('historyImport.stopScan') : t('historyImport.refresh')))),
      h('div',{className:'cn-h-meta'},
        h('span',{role:'status'},scanning?t('historyImport.scanning')+' · ':'',t('historyImport.found',{count:visible.length,total:rows.length})),
        mode==='discover'&&agent!=='claude-code'&&h('label',null,h('input',{type:'checkbox',checked:scope==='all',disabled:busy||syncing,onChange:e=>setScope(e.currentTarget.checked?'all':'primary')}),t('historyImport.allFiles'))),
      scanError&&h('div',{role:'alert'},scanError),
      warningGroups.length>0&&h('details',{style:{fontSize:12,maxHeight:92,overflow:'auto'}},
        h('summary',{style:{cursor:'pointer'}},t('historyImport.warnings',{count:warningGroups.length})),
        ...warningGroups.map(({message,count})=>h('div',{key:message,style:{overflowWrap:'anywhere'}},message,' × ',count))),
      h('div',{className:'cn-h-grid'},
        h('nav',{'aria-label':t('historyImport.workspaces')},choose('',t('historyImport.workspaces'),matches.length),...workspaces.filter(g=>g.id===workspace||counts.has(g.id)).map(g=>choose(g.id,g.name+(g.rows[0]?.workspaceRoots ? " · "+g.rows[0].workspaceRoots.length : ""),counts.get(g.id)??0,g.cwd))),
        h('div',{className:'cn-h-results',ref:list},
          !visible.length&&h('div',{style:{padding:24,textAlign:'center'}},scanning?t('historyImport.scanning'):scanned?t('historyImport.noMatches'):t('historyImport.empty')),
          ...visible.slice(0,limit).map(row=>h('article',{key:row.key},
            h('details',null,
              h('summary',{title:label(row)},
                h('span',{className:'cn-h-line'},h('strong',null,label(row)),h('time',null,Number.isFinite(row.modifiedAt)?historyTime(new Date(row.modifiedAt).toISOString()):'')),
                row.preview&&row.preview!==label(row)&&h('span',{className:'cn-h-preview'},row.preview)),
              h('div',{className:'cn-h-extra'},row.preview&&h('p',null,row.preview),...(row.workspaceRoots??[row.cwd]).map(path=>h('div',{key:path},path)),row.originalCwd&&h('div',null,t('historyImport.originalPath'), ' · ',row.originalCwd),h('code',null,row.providerSessionId),row.unavailable&&h('div',null,row.unavailable))),
            h('div',{className:'cn-h-line'},
              h('small',{title:row.cwd},[row.agent==='codex'?'Codex':row.agent==='antigravity'?'Antigravity':'Claude Code',row.originalCwd?row.cwd:row.cwd.split(/[\\/]/).filter(Boolean).pop()||row.cwd,row.workspaceRoots ? '+'+(row.workspaceRoots.length-1) : '',row.subagent?t('historyImport.child'):'',row.agentCreated?t('historyImport.agentCreated'):'',row.archived?t('historyImport.archived'):'',row.targetSessionId?(row.complete ? t('historyImport.imported') : t('historyImport.partial')):''].filter(Boolean).join(' · ')),
              row.agent === 'codex' && row.targetSessionId && row.complete && !row.unavailable && !row.originalCwd && !row.archived && !row.subagent &&
                h(DshButton, { disabled: busy || syncing || scanning, onClick: () => void compactNew(row) }, t('historyImport.compactNew')),
              row.unavailable?h('span',{style:{fontSize:12,color:'var(--dsw-alias-state-warning-primary,#a96900)'},title:row.unavailable},t('historyImport.blocked')):h(DshButton,{disabled:busy||syncing||scanning,onClick:()=>void sync(row)},(row.targetSessionId ? t('historyImport.sync') : t('historyImport.import')))))),
          visible.length>limit&&h(DshButton,{onClick:()=>setLimit(n=>n+40)},t('historyImport.more')))),
      h('div',{className:'cn-h-meta'},h('span',{role:'status'},notice||t('historyImport.tip')),
        syncing&&h(DshButton,{disabled:stopping||busy,onClick:()=>void pauseJob()},(stopping ? t('historyImport.stopping') : t('historyImport.pause'))))))
}

const pickerStyles = `
.cn-history-picker.cn-history-picker{width:min(940px,100%);max-height:100%;padding-bottom:12px}
.cn-history-picker>div{min-height:0;overflow:auto}
.cn-h-tools,.cn-h-meta,.cn-h-line{display:flex;align-items:center;gap:10px;justify-content:space-between}
.cn-h-tools{flex-wrap:wrap}
.cn-h-tools select,.cn-h-tools input{background:var(--dsw-specific-input-major,Canvas);color:inherit;border:1px solid #8885;border-radius:8px;height:34px;padding:0 9px;font-size:13px}
.cn-h-tools input{flex:1 1 210px;min-width:0}
.cn-h-meta{flex-wrap:wrap;font-size:12px;color:var(--dsw-alias-label-secondary,GrayText);margin:10px 0 4px}
.cn-h-meta label{display:flex;gap:5px;align-items:center;cursor:pointer}
.cn-h-grid{display:grid;grid-template-columns:clamp(180px,26%,250px) minmax(0,1fr);height:clamp(240px,53vh,600px);margin-top:6px;border-block:1px solid #8884;font-size:13px}
.cn-h-grid nav,.cn-h-results{overflow:auto;overscroll-behavior:contain}
.cn-h-grid nav{border-right:1px solid #8884;padding:8px 8px 8px 0}
.cn-h-grid nav button{display:flex;width:100%;gap:8px;align-items:center;justify-content:space-between;border:none;border-radius:8px;text-align:left;padding:10px;color:inherit;background:none;cursor:pointer;font:inherit}
.cn-h-grid nav button:hover,.cn-h-results article:hover{background:#8881}
.cn-h-grid nav button[aria-pressed=true]{background:color-mix(in srgb,var(--dsw-alias-button-info-fill,#4285ee) 16%, transparent);font-weight:600}
.cn-h-grid nav span,.cn-h-grid small,.cn-h-line strong{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
.cn-h-grid small,.cn-h-grid time{display:block;color:var(--dsw-alias-label-secondary,GrayText);font-size:12px;font-weight:400}
.cn-h-grid nav small{margin-top:4px;font-size:11px}
.cn-h-results article{border-bottom:1px solid #8883;padding:14px 16px 10px;line-height:1.5}
.cn-h-results summary{list-style:none;cursor:pointer;margin-bottom:7px}
.cn-h-results summary::-webkit-details-marker{display:none}
.cn-h-line strong{font-size:14px}
.cn-h-line time,.cn-h-line button{flex-shrink:0}
.cn-h-preview{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere;opacity:.8;margin-top:4px}
.cn-h-results details[open] .cn-h-preview{display:none}
.cn-h-results details[open] strong{white-space:normal;overflow-wrap:anywhere}
.cn-h-extra{overflow-wrap:anywhere;padding:10px;background:#8881;border-radius:8px;margin-bottom:8px}
.cn-h-extra p{margin:0 0 8px}
.cn-h-extra code{font-size:11px;user-select:text}
@media(max-width:700px){.cn-h-grid{grid-template-columns:minmax(0,1fr);grid-template-rows:auto 1fr}.cn-h-grid nav{display:flex;border-right:none;max-height:70px}.cn-h-grid nav button{flex:none;width:auto;max-width:190px}.cn-h-grid nav small{display:none}.cn-h-line time{font-size:11px}.cn-h-results article{padding-inline:6px}}
`
