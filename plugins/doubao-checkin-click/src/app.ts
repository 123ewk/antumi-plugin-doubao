import { execFile } from 'node:child_process'
import { access } from 'node:fs/promises'
import { z } from 'zod'
import { windowsPowerShell, windowsSystemExe } from '../../../shared/doubao-auth.js'
import { DOUBAO_SCHEME } from '../../../shared/doubao-client-versions.js'

// Windows-only helpers for the Doubao desktop app: finding its executable from the registered URL
// scheme, checking whether an already running copy exposes UI Automation, launching it and clicking
// the real check-in button with a real mouse event, and fully exiting its process tree.

const REG_TIMEOUT_MS = 3_000
const QUERY_TIMEOUT_MS = 8_000
const CLICK_TIMEOUT_MS = 40_000
const CLOSE_TIMEOUT_MS = 12_000

export type RunPowerShell = (
  script: string,
  options: { env?: Record<string, string>; timeoutMs?: number; signal?: AbortSignal }
) => Promise<string>

export type ClickAppDeps = {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  queryRegistry?: (key: string) => Promise<string | null>
  exists?: (file: string) => Promise<boolean>
  runPowerShell?: RunPowerShell
}

export type DoubaoProcess = { processId: number; commandLine: string }

export function parseRegistryExecutable(output: string): string | null {
  const match = /\bREG_(?:EXPAND_)?SZ\s+(.+)$/m.exec(output)
  if (!match) return null
  const command = match[1]!.trim()
  const quoted = /^"([^"]+)"/.exec(command)
  if (quoted) return quoted[1]!
  const bare = /^(\S+)/.exec(command)
  return bare ? bare[1]! : null
}

function defaultRunPowerShell(env: NodeJS.ProcessEnv): RunPowerShell {
  return (script, options) => new Promise((resolve, reject) => {
    const child = execFile(
      windowsPowerShell(env),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      {
        encoding: 'utf8',
        windowsHide: true,
        timeout: options.timeoutMs ?? QUERY_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
        env: { ...env, ...(options.env ?? {}) },
        ...(options.signal ? { signal: options.signal } : {})
      },
      (error, stdout) => {
        if (error) reject(new Error('PowerShell helper failed'))
        else resolve(stdout)
      }
    )
    child.stdin?.end()
  })
}

async function fileExists(file: string): Promise<boolean> {
  try {
    await access(file)
    return true
  } catch {
    return false
  }
}

function queryRegistry(key: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(windowsSystemExe('reg.exe', env), ['query', key, '/ve'], { encoding: 'utf8', windowsHide: true, timeout: REG_TIMEOUT_MS }, (error, stdout) => {
      resolve(error ? null : stdout)
    })
  })
}

// Finds the Doubao desktop executable from the URL scheme command its installer registered. No
// install directory or executable version is hardcoded.
export async function resolveInstalledExecutable(deps: ClickAppDeps = {}): Promise<string | null> {
  if ((deps.platform ?? process.platform) !== 'win32') return null
  const env = deps.env ?? process.env
  const query = deps.queryRegistry ?? ((key) => queryRegistry(key, env))
  const exists = deps.exists ?? fileExists
  const keys = [
    `HKCR\\${DOUBAO_SCHEME}\\shell\\open\\command`,
    `HKCU\\Software\\Classes\\${DOUBAO_SCHEME}\\shell\\open\\command`,
    `HKLM\\Software\\Classes\\${DOUBAO_SCHEME}\\shell\\open\\command`
  ]
  for (const key of keys) {
    const output = await query(key).catch(() => null)
    const executable = output ? parseRegistryExecutable(output) : null
    if (executable && await exists(executable)) return executable
  }
  return null
}

const ProcessList = z.object({
  processes: z.array(z.object({
    ProcessId: z.number().int().positive(),
    CommandLine: z.string().nullable().optional()
  })).default([])
})

export async function listDoubaoProcesses(deps: ClickAppDeps = {}, signal?: AbortSignal): Promise<DoubaoProcess[]> {
  if ((deps.platform ?? process.platform) !== 'win32') return []
  const env = deps.env ?? process.env
  const run = deps.runPowerShell ?? defaultRunPowerShell(env)
  const script = [
    "$procs = @(Get-CimInstance Win32_Process -Filter \"Name='Doubao.exe'\" | Where-Object { $_.CommandLine -notmatch '--type=' } | ForEach-Object { @{ ProcessId = [int]$_.ProcessId; CommandLine = [string]$_.CommandLine } })",
    '@{ processes = $procs } | ConvertTo-Json -Compress -Depth 3'
  ].join('; ')
  const stdout = await run(script, { timeoutMs: QUERY_TIMEOUT_MS, ...(signal ? { signal } : {}) })
  const trimmed = stdout.trim()
  if (!trimmed) return []
  const parsed = ProcessList.safeParse(JSON.parse(trimmed))
  if (!parsed.success) return []
  return parsed.data.processes.map((entry) => ({ processId: entry.ProcessId, commandLine: entry.CommandLine ?? '' }))
}

export const ACCESSIBILITY_FLAG = '--force-renderer-accessibility'

export function hasRunningWithoutAccessibility(processes: readonly DoubaoProcess[]): boolean {
  return processes.some((entry) => !entry.commandLine.includes(ACCESSIBILITY_FLAG))
}

const CLICK_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class AntumiDoubaoClick {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint wp);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder b, int n);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  public struct RECT { public int L, T, R, B; }
  public struct POINT { public int X, Y; }
}
"@
try { [AntumiDoubaoClick]::SetProcessDpiAwarenessContext([IntPtr](-4)) | Out-Null } catch { try { [AntumiDoubaoClick]::SetProcessDPIAware() | Out-Null } catch {} }

function Finish($obj) {
  [Console]::Out.Write(($obj | ConvertTo-Json -Compress))
  exit 0
}

function Get-MainProcesses {
  @(Get-CimInstance Win32_Process -Filter "Name='Doubao.exe'" | Where-Object { $_.CommandLine -notmatch '--type=' })
}

function Find-MainWindow([uint32[]]$pids) {
  $script:found = $null
  $script:bestArea = 0
  $cb = [AntumiDoubaoClick+EnumProc]{
    param($h, $l)
    $wp = [uint32]0
    [AntumiDoubaoClick]::GetWindowThreadProcessId($h, [ref]$wp) | Out-Null
    if ($pids -contains $wp) {
      $cls = New-Object System.Text.StringBuilder 256
      [AntumiDoubaoClick]::GetClassName($h, $cls, 256) | Out-Null
      if ($cls.ToString() -eq 'Chrome_WidgetWin_1') {
        $r = New-Object AntumiDoubaoClick+RECT
        [AntumiDoubaoClick]::GetWindowRect($h, [ref]$r) | Out-Null
        $w = $r.R - $r.L; $h2 = $r.B - $r.T
        $area = $w * $h2
        if ($area -gt $script:bestArea) { $script:bestArea = $area; $script:found = [pscustomobject]@{ H = $h; W = $w; Hgt = $h2 } }
      }
    }
    return $true
  }
  [AntumiDoubaoClick]::EnumWindows($cb, [IntPtr]::Zero) | Out-Null
  $script:found
}

function Find-CheckinButton([IntPtr]$window) {
  try { $root = [System.Windows.Automation.AutomationElement]::FromHandle($window) } catch { return $null }
  $all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
  foreach ($el in $all) {
    $c = $el.Current
    $name = [string]$c.Name
    if ($name -match '已签到|明日再来|明天再来') { $script:seenChecked = $true }
    if ($c.ControlType.ProgrammaticName -eq 'ControlType.Button' -and $name -match '签到' -and $name -notmatch '已签到') {
      $r = $c.BoundingRectangle
      if ($c.IsEnabled -and -not $c.IsOffscreen -and $r.Width -gt 0 -and $r.Height -gt 0) {
        return [pscustomobject]@{ X = [int]$r.X; Y = [int]$r.Y; W = [int]$r.Width; H = [int]$r.Height }
      }
    }
  }
  return $null
}

try {
  Add-Type -AssemblyName UIAutomationClient
  Add-Type -AssemblyName UIAutomationTypes
} catch {
  Finish @{ ok = $false; code = 'uia-unavailable' }
}

$procs = Get-MainProcesses
if ($procs.Count -eq 0) {
  $exe = $env:ANTUMI_DOUBAO_EXE
  if (-not $exe -or -not (Test-Path -LiteralPath $exe)) { Finish @{ ok = $false; code = 'app-missing' } }
  Start-Process -FilePath $exe -ArgumentList '--force-renderer-accessibility' | Out-Null
  $deadline = (Get-Date).AddSeconds(15)
  do {
    Start-Sleep -Milliseconds 350
    $procs = Get-MainProcesses
  } while ($procs.Count -eq 0 -and (Get-Date) -lt $deadline)
  if ($procs.Count -eq 0) { Finish @{ ok = $false; code = 'launch-timeout' } }
}

$pids = @($procs | ForEach-Object { [uint32]$_.ProcessId })
$win = $null
$deadline = (Get-Date).AddSeconds(12)
do {
  $win = Find-MainWindow $pids
  if ($win -and $win.W -gt 200 -and $win.Hgt -gt 200) { break }
  $procs = Get-MainProcesses
  $pids = @($procs | ForEach-Object { [uint32]$_.ProcessId })
  Start-Sleep -Milliseconds 350
} while ((Get-Date) -lt $deadline)
if (-not $win -or $win.W -le 200 -or $win.Hgt -le 200) { Finish @{ ok = $false; code = 'window-timeout' } }

$h = $win.H
if ([AntumiDoubaoClick]::IsIconic($h)) { [AntumiDoubaoClick]::ShowWindow($h, 9) | Out-Null }
[AntumiDoubaoClick]::SetWindowPos($h, [IntPtr](-1), 0, 0, 0, 0, 0x0001 -bor 0x0002 -bor 0x0040) | Out-Null
[AntumiDoubaoClick]::SetForegroundWindow($h) | Out-Null
Start-Sleep -Milliseconds 400

$button = $null
$deadline = (Get-Date).AddSeconds(10)
do {
  $script:seenChecked = $false
  $button = Find-CheckinButton $h
  if ($button) { break }
  if ($script:seenChecked) { break }
  Start-Sleep -Milliseconds 350
} while ((Get-Date) -lt $deadline)

if (-not $button) {
  [AntumiDoubaoClick]::SetWindowPos($h, [IntPtr](-2), 0, 0, 0, 0, 0x0001 -bor 0x0002) | Out-Null
  if ($script:seenChecked) { Finish @{ ok = $false; code = 'already-checked-in' } }
  try { $root = [System.Windows.Automation.AutomationElement]::FromHandle($h); $count = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition).Count } catch { $count = 0 }
  if ($count -lt 40) { Finish @{ ok = $false; code = 'accessibility-unavailable' } }
  Finish @{ ok = $false; code = 'button-not-found' }
}

$cx = $button.X + [int]($button.W / 2)
$cy = $button.Y + [int]($button.H / 2)
$saved = New-Object AntumiDoubaoClick+POINT
[AntumiDoubaoClick]::GetCursorPos([ref]$saved) | Out-Null
$clicked = $false
if ([AntumiDoubaoClick]::SetCursorPos($cx, $cy)) {
  Start-Sleep -Milliseconds 120
  [AntumiDoubaoClick]::mouse_event(0x0002, 0, 0, 0, [UIntPtr]::Zero)
  Start-Sleep -Milliseconds 70
  [AntumiDoubaoClick]::mouse_event(0x0004, 0, 0, 0, [UIntPtr]::Zero)
  $clicked = $true
  Start-Sleep -Milliseconds 220
  [AntumiDoubaoClick]::SetCursorPos($saved.X, $saved.Y) | Out-Null
}
[AntumiDoubaoClick]::SetWindowPos($h, [IntPtr](-2), 0, 0, 0, 0, 0x0001 -bor 0x0002) | Out-Null
if ($clicked) { Finish @{ ok = $true; clicked = $true } }
Finish @{ ok = $false; code = 'click-failed' }
`

const ClickResult = z.object({
  ok: z.boolean(),
  clicked: z.boolean().optional(),
  code: z.string().optional()
})

export type ClickResult =
  | { ok: true; clicked: true }
  | { ok: false; code: string }

export async function clickCheckinButton(executable: string, deps: ClickAppDeps = {}, signal?: AbortSignal): Promise<ClickResult> {
  if ((deps.platform ?? process.platform) !== 'win32') return { ok: false, code: 'unsupported-platform' }
  const env = deps.env ?? process.env
  const run = deps.runPowerShell ?? defaultRunPowerShell(env)
  let stdout: string
  try {
    stdout = await run(CLICK_SCRIPT, {
      env: { ANTUMI_DOUBAO_EXE: executable },
      timeoutMs: CLICK_TIMEOUT_MS,
      ...(signal ? { signal } : {})
    })
  } catch {
    return { ok: false, code: 'automation-failed' }
  }
  const parsed = ClickResult.safeParse(safeJson(stdout))
  if (!parsed.success) return { ok: false, code: 'automation-failed' }
  if (parsed.data.ok && parsed.data.clicked === true) return { ok: true, clicked: true }
  return { ok: false, code: parsed.data.code ?? 'automation-failed' }
}

const CLOSE_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$deadline = (Get-Date).AddSeconds(5)
do {
  $procs = @(Get-CimInstance Win32_Process -Filter "Name='Doubao.exe'")
  foreach ($p in $procs) {
    try { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
  }
  Start-Sleep -Milliseconds 250
  $left = @(Get-CimInstance Win32_Process -Filter "Name='Doubao.exe'").Count
  if ($left -eq 0) { break }
} while ((Get-Date) -lt $deadline)
$left = @(Get-CimInstance Win32_Process -Filter "Name='Doubao.exe'").Count
@{ ok = ($left -eq 0); closed = ($left -eq 0) } | ConvertTo-Json -Compress
`

const CloseResult = z.object({ ok: z.boolean(), closed: z.boolean().optional() })

// Exits every Doubao.exe process (the main process and its renderer/utility children together).
export async function closeDoubaoApp(deps: ClickAppDeps = {}): Promise<boolean> {
  if ((deps.platform ?? process.platform) !== 'win32') return false
  const env = deps.env ?? process.env
  const run = deps.runPowerShell ?? defaultRunPowerShell(env)
  try {
    const stdout = await run(CLOSE_SCRIPT, { timeoutMs: CLOSE_TIMEOUT_MS })
    const parsed = CloseResult.safeParse(safeJson(stdout))
    return parsed.success && parsed.data.ok
  } catch {
    return false
  }
}

function safeJson(stdout: string): unknown {
  try {
    return JSON.parse(stdout.trim()) as unknown
  } catch {
    return null
  }
}
