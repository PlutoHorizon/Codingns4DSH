import type {MarkdownLabels} from '@deepseek-ai/dsh-client-ui-primitives'

export interface MarkdownTranslationLabels extends MarkdownLabels {
  readonly code: MarkdownLabels['code'] & {
    readonly toolbarLabels: NonNullable<MarkdownLabels['code']['toolbarLabels']>
  }
}

export function createMarkdownLabels(chatT: (key: string) => string): MarkdownTranslationLabels {
  return {
    code: {
      copyLabel: chatT('copy'),
      copiedLabel: chatT('copied'),
      toolbarLabels: {
        codeLabel: chatT('codeBlock.title'),
        wrapLabel: chatT('codeBlock.wrap'),
        unwrapLabel: chatT('codeBlock.unwrap'),
      },
    },
    footnotes: chatT('markdown.footnotes'),
  }
}

