import {readFile} from 'node:fs/promises'
import ts from 'typescript'
// Exercise the exact installed host assembler, whose public bundle uses DSH's
// browser module loader. Limit Node transpilation to this package's sources.
export async function load(url,context,nextLoad) {
 if (!url.includes('/@deepseek-ai/dsh-client-ui-conversation/src/') || !url.endsWith('.ts')) return nextLoad(url,context)
 return {format:'module',shortCircuit:true,source:ts.transpileModule(await readFile(new URL(url),'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText}
}
