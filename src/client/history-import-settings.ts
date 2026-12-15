import { createElement as h, type ReactElement } from 'react'
import type { FeaturePanelProps } from './features/types.js'
import { HistoryImportControl } from './history-import.js'
import { useCodingNsTranslator } from './locale.js'
import { rememberCliSessionConfig } from './cli-session-config-cache.js'
import { dshSettingsListRowStyle, dshSettingsRowTitleStyle, dshSettingsRowHelpStyle } from './theme.js'

export function HistoryImportSettings({ services, enabled }: FeaturePanelProps): ReactElement {
  const t = useCodingNsTranslator(services.locale)
  const title = t('historyImport.settingsTitle')
  return h('div', {
    role: 'group', 'aria-label': title,
    style: { ...dshSettingsListRowStyle, flexWrap: 'wrap', borderBottom: 'none', paddingBottom: 14 },
  },
    h('div', { style: { flex: '1 1 210px', minWidth: 0, overflowWrap: 'anywhere' } },
      h('strong', { style: dshSettingsRowTitleStyle }, title),
      h('span', { style: dshSettingsRowHelpStyle }, t('historyImport.settingsHelp')),
    ),
    h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 8, minWidth: 0 } },
      h(HistoryImportControl, {
        t, rpc: services.rpc, enabled,
        onBound: (sessionId, config) => {
          rememberCliSessionConfig(services.rpc, sessionId, config)
          void import('./cli-slots.js').then(({ publishSelection }) => publishSelection(sessionId, config))
        },
      }),
    ),
  )
}
