import { spawnSync } from 'node:child_process'
import { detectBinary } from './binary-detection.js'
import { codexCliCandidates } from './desktop-app-runtime.js'
import { readAdapterInstallLocationOverride } from './install-location-override.js'
import { findWindowsCodex } from './windows-codex.js'

/** Keep metadata probes and chat sessions on the same CLI discovery policy. */
export async function detectCodexBinary(
  binaries: readonly string[] = codexCliCandidates(),
  run = spawnSync,
  allowDesktopFallback = true,
) {
  const adapterId = 'codex'
  const probe = (candidates: readonly string[]) => detectBinary({ adapterId, binaries: candidates, spawnSync: run })
  const result = await probe(binaries)
  if (result.installed || process.platform !== 'win32' || !allowDesktopFallback
    || readAdapterInstallLocationOverride(adapterId) !== null) return result
  const executable = await findWindowsCodex()
  return executable ? probe([executable]) : result
}
