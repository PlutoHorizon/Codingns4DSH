import { execFile } from 'node:child_process'
import { basename, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

// A GUI launch need not inherit the CLI path of the Codex terminal.
// Only accept signed desktop binaries. No user input is interpolated into PowerShell.
const discover = String.raw`$env:PSModulePath = "$PSHOME\Modules"
$paths = @(Get-ChildItem -Path "$env:LOCALAPPDATA\OpenAI\Codex\bin\*\codex.exe" -File -ErrorAction SilentlyContinue |
  Sort-Object LastWriteTime -Descending | Select-Object -ExpandProperty FullName)
$app = Get-AppxPackage OpenAI.Codex -ErrorAction SilentlyContinue
if ($app) { $paths += Join-Path $app.InstallLocation 'app\resources\codex.exe' }
foreach ($file in $paths) {
  if (!(Test-Path -LiteralPath $file -PathType Leaf)) { continue }
  $sig = Get-AuthenticodeSignature -LiteralPath $file -ErrorAction SilentlyContinue
  if ($sig.Status -eq 'Valid' -and $sig.SignerCertificate.Subject -match '(?:^|,\s*)O="?OpenAI(?: OpCo)?(?:, LLC)?"?(?:,|$)') {
    [Console]::Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($file)))
    break
  }
}`

export async function findWindowsCodex(): Promise<string | undefined> {
  const root = process.env.SystemRoot
  if (process.platform !== 'win32' || !root || !isAbsolute(root)) return
  try {
    const shell = join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const { stdout } = await run(shell, ['-NoProfile', '-NonInteractive', '-Command', discover], {
      windowsHide: true, timeout: 12000, encoding: 'utf8',
    })
    const file = Buffer.from(stdout.trim(), 'base64').toString('utf8')
    if (isAbsolute(file) && basename(file).toLowerCase() === 'codex.exe') return file
  } catch {
    // Appx and PowerShell may be unavailable. Keep the original detection result.
  }
}
