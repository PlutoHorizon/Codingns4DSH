/** Host-injected context is preserved, but is not a human question or a title. */
export function isHistoryContext(text: string): boolean {
  const value = text.trim()
  return /^<(environment_context|user_instructions|external_codex_apps_[a-zA-Z0-9_]+)>[\s\S]*<\/\1>$/.test(value)
    || /^# AGENTS\.md instructions for /.test(value)
}
export function historyTitle(text: string): string {
  if (isHistoryContext(text)) return ''
  const normalized = text.replace(/^\[历史 · [^\]]+\]\s*/, '').replace(/\s+/g,' ').trim()
  let title = ''
  for (const char of normalized) { if (new TextEncoder().encode(title + char).length > 72) break; title += char }
  return title
}
