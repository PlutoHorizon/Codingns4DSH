import {DshMarkdownText} from '../dsh-capabilities/client/primitives-adapter.js'
import {createMarkdownLabels} from './markdown-labels.js'
import {ExternalToolContent} from './external-tool-stream.js'
import { isHistoryContext } from '../shared/contracts/history-display.js'
import { createElement as h, useSyncExternalStore } from 'react'
import type { ReactElement, ComponentType } from 'react'
import type { ConversationNodeDefinition } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { HistoryMessage } from '../shared/contracts/history-import.js'
import type { CodingNsClientServices } from './features/types.js'
import { dshThemeColor } from './theme.js'
import { resolveCodingNsTranslator, type CodingNsTranslator } from './locale.js'

interface RecordData { id: string; group: string; agent: string; message: HistoryMessage }
declare module '@deepseek-ai/dsh-client-ui-conversation/client' {
  interface ConversationTurnDataMap { codingnsHistoryAdmission: boolean }
}
const kind = 'codingns-imported-history'
// Persisted records from earlier versions use this prefix as their tool tag.
const historyToolPrefix = /^\[历史工具记录[^\]]*\]\s*/u
function record(event: unknown): RecordData | undefined {
  const e = event as {type?:string;data?:RecordData}
  return e?.type === 'plugin:codingns/history-message' && typeof e.data?.group === 'string' && typeof e.data?.message?.text === 'string' ? e.data : undefined
}
export function historyTime(timestamp: string, locale?: string): string {
  const date = new Date(timestamp)
  return timestamp && Number.isFinite(date.getTime()) ? new Intl.DateTimeFormat(locale, {year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}).format(date) : ''
}
/** All records can start a fragment, so loading a window mid-turn still renders it. */
export function createHistoryDefinition(): ConversationNodeDefinition<readonly RecordData[]> {
  return {
    kind, target:'chat',
    match(event) { const data = record(event); return data ? {id:data.group,role:'start'} : null },
    start(_context, match) { return [record(match.event)!] },
    update(context, match) { return [...context.state,record(match.event)!].slice(-100) },
    buildViewNode(context) {
      if (!context.state?.length) return null
      return {key:context.key,kind,id:context.id,target:'chat',anchorSeq:context.start?.event.seq ?? context.matches[0]?.event.seq ?? 0,location:{kind:'session'},visibility:'visible',data:context.state}
    },
  }
}
export function HistoryView({node,t = resolveCodingNsTranslator()}: {node:{data:readonly RecordData[]}; t?: CodingNsTranslator}): ReactElement {
  const markdownLabels = createMarkdownLabels(t)
  const toolRecords = node.data.filter(({message})=>historyToolPrefix.test(message.text))
  return h('section', {'data-codingns-history-turn':node.data[0]?.group,style:{display:'flex',flexDirection:'column',gap:12,margin:'12px 0',minWidth:0}},
    ...node.data.map(({id,agent,message:m}) => {
      const tools = historyToolPrefix.test(m.text)
      if (tools) {
        if (id !== toolRecords[0]?.id) return null
        return h('details',{key:'tools-'+id,'data-codingns-history-tools':true,style:{border:'1px solid '+dshThemeColor.border,borderRadius:8,padding:'8px 12px',fontSize:13}},
          h('summary',{style:{cursor:'pointer',color:dshThemeColor.labelSecondary}},t('historyImport.toolRecords',{count:toolRecords.length})),
          h('div',{style:{maxHeight:280,overflowY:'auto',marginTop:8}},...toolRecords.map(({id:toolId,message:tool})=>h('div',{key:toolId,style:{borderTop:'1px solid '+dshThemeColor.border,padding:'8px 0'}},
            h('time',{dateTime:tool.timestamp,style:{fontSize:11,color:dshThemeColor.labelTertiary}},historyTime(tool.timestamp)),
            h(ExternalToolContent,{arguments:tool.text.replace(historyToolPrefix,'')})))))
      }
      const context = isHistoryContext(m.text)
      const body = m.role === 'assistant' && !context
        ? h('div',{style:{minWidth:0,overflowWrap:'anywhere'}},h(DshMarkdownText,{text:m.text,labels:markdownLabels,streaming:false,omitHtml:true}))
        : h('div',{style:{whiteSpace:'pre-wrap',overflowWrap:'anywhere',lineHeight:1.6}},m.text)
      return h('article',{key:id,style:{alignSelf:m.role === 'user'?'flex-end':'stretch',maxWidth:m.role === 'user'?'88%':'100%',padding:'10px 14px',borderRadius:12,background:m.role === 'user'?dshThemeColor.inputBackground:undefined}},
        h('div',{style:{fontSize:12,color:dshThemeColor.labelTertiary,marginBottom:6}},m.role === 'user'?t('historyImport.you'):agent === 'codex'?'Codex':agent === 'antigravity'?'Antigravity':'Claude Code', ' · ', h('time',{dateTime:m.timestamp,title:m.timestamp},historyTime(m.timestamp))),
        context ? h('details',undefined,h('summary',undefined,t('historyImport.nativeContext')),body) : body)
    }))
}
export function registerHistoryConversationUi(services: CodingNsClientServices): () => void {
  const conversation = services.uiConversation as {events?:{register(definition:ConversationNodeDefinition):()=>void}} | undefined
  if (!conversation?.events?.register || !services.slots) return () => {}
  const removeAdmission = conversation.events.register({
    kind:'codingnsHistoryAdmission',
    match(event: any) { return event.type === 'plugin:codingns/history-admission' ? {id:String(event.data.turn),role:'start'} : null },
    start(_context: any,match: any) { return match.event.data.turn },
    update(context: any) { return context.state },
    buildLocationData(context: any,scope: string) { return scope === 'turn' ? {kind:'turn',turn:context.state,key:'codingnsHistoryAdmission',value:true} : null },
  } as ConversationNodeDefinition)
  // Wrap the released renderer through its public slot, preserving all native
  // injections. Only our marked, step-free import boundary suppresses timing.
  const renderer = services.slots as any
  const original = renderer.entries('conversation.chat.node').find((entry: any)=>entry.options.key === 'turn-process')
  let removeBoundary = () => {}
  if (original) {
    const Wrapped = (props: any): ReactElement | null => {
      const turn = props.node?.location?.turn
      const source = turn?.data.source('codingnsHistoryAdmission')
      const marked = useSyncExternalStore(source?.subscribe ?? (()=>()=>{}),source?.getSnapshot ?? (()=>false))
      if (marked && turn.steps.length === 0) return null
      return h(original.component as ComponentType<any>,props)
    }
    removeBoundary = renderer.inject('conversation.chat.node',()=>renderer.register({name:'conversation.chat.node',key:'turn-process',priority:-100,...(original.locale ? {locale:original.locale}:{}),...(original.inject ? {inject:original.inject}:{}),...(original.store ? {store:original.store}:{}),...(original.children ? {children:original.children}:{})},Wrapped))
  }
  const removeDefinition = conversation.events.register(createHistoryDefinition())
  const slots = services.slots as unknown as {inject(key:string,cb:()=>()=>void):()=>void;register(options:Record<string,unknown>,view:typeof HistoryView):()=>void}
  const removeRenderer = slots.inject('conversation.chat.node',()=>slots.register({name:'conversation.chat.node',key:kind,inject:()=>({t:resolveCodingNsTranslator(services.locale)})},HistoryView))
  return () => { removeRenderer();removeBoundary();removeDefinition();removeAdmission() }
}
