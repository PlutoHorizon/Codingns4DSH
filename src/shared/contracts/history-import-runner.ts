import type {HistoryImportResult} from './history-import.js'

/** One committed page at a time. Cancellation pauses between commits, not mid-write. */
export async function runHistoryImport(options: {
  page(): Promise<HistoryImportResult>
  signal: AbortSignal
  paused(): boolean
  progress(result: HistoryImportResult, totalImported: number): void
}) {
  let previous: HistoryImportResult | undefined, totalImported=0
  const deadline=Date.now()+10*60*1000
  for(let batch=0;batch<10000;batch++){
    options.signal.throwIfAborted()
    if(options.paused()||Date.now()>=deadline)return {state:'paused' as const,totalImported,last:previous}
    const result=await options.page()
    options.signal.throwIfAborted()
    if(!Number.isSafeInteger(result.offset)||result.offset<0||result.offset>result.sourceBytes)throw Error('历史导入返回了无效进度')
    if(previous&&(result.sessionId!==previous.sessionId||result.offset<previous.offset))throw Error('历史导入目标或游标发生变化，已停止')
    totalImported+=result.imported
    options.progress(result,totalImported)
    if(result.complete)return {state:'complete' as const,totalImported,last:result}
    if(result.offset===(previous?.offset??0))return {state:'waiting' as const,totalImported,last:result}
    previous=result
    // Yield rendering and cancellation between bounded RPCs, without accumulating pages.
    await new Promise<void>(resolve=>setTimeout(resolve,0))
  }
  return {state:'paused' as const,totalImported,last:previous}
}
