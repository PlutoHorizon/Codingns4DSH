import type {HistoryCandidate} from '../shared/contracts/history-import.js'

/** Group the merged search results; full paths keep same-name projects distinct. */
export function historyWorkspaces(rows: readonly HistoryCandidate[], filter = '') {
  const query=filter.toLocaleLowerCase().trim().split(/\s+/).filter(Boolean)
  const groups=new Map<string,{cwd:string;name:string;rows:HistoryCandidate[]}>()
  for(const row of rows){
    const haystack=[row.title,row.preview,row.projectName,row.cwd,row.originalCwd,row.providerSessionId,row.targetSessionId,row.agent].join(' ').toLocaleLowerCase()
    if(!query.every(word=>haystack.includes(word)))continue
    let group=groups.get(row.cwd)
    if(!group){group={cwd:row.cwd,name:row.projectName||row.cwd.replace(/[\\/]+$/,'').split(/[\\/]/).pop()||row.cwd,rows:[]};groups.set(row.cwd,group)}
    group.rows.push(row)
  }
  for(const group of groups.values())group.rows.sort((a,b)=>b.modifiedAt-a.modifiedAt||a.key.localeCompare(b.key))
  return [...groups.values()].sort((a,b)=>(b.rows[0]?.modifiedAt??0)-(a.rows[0]?.modifiedAt??0)||a.cwd.localeCompare(b.cwd))
}
export function historyWarnings(errors: readonly string[]) {
  const counts=new Map<string,number>()
  for(const message of errors)counts.set(message,(counts.get(message)??0)+1)
  return [...counts].map(([message,count])=>({message,count}))
}
