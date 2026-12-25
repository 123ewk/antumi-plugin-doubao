import { describe, expect, it, vi } from 'vitest'
import {
  clickCheckinButton,
  closeDoubaoApp,
  parseRegistryExecutable,
  resolveInstalledExecutable
} from './app.js'

describe('Doubao desktop app helpers', () => {
  it('parses registered scheme commands and finds the executable from HKCR/HKCU/HKLM without a fixed path', async () => {
    expect(parseRegistryExecutable('    (默认)    REG_SZ    "C:\\Apps\\Doubao\\Doubao.exe" -- --open-url="%1"')).toBe('C:\\Apps\\Doubao\\Doubao.exe')
    expect(parseRegistryExecutable('(Default) REG_EXPAND_SZ C:\\Apps\\Doubao\\Doubao.exe --open-url="%1"')).toBe('C:\\Apps\\Doubao\\Doubao.exe')
    expect(parseRegistryExecutable('ERROR: not found')).toBeNull()
    const custom = 'D:\\Custom\\Doubao\\Doubao.exe'
    expect(await resolveInstalledExecutable({
      platform: 'win32',
      queryRegistry: async (key) => key.startsWith('HKCR') ? `REG_SZ "${custom}" -- --open-url="%1"` : null,
      exists: async (file) => file === custom
    })).toBe(custom)
    expect(await resolveInstalledExecutable({
      platform: 'win32',
      queryRegistry: async (key) => key.startsWith('HKCU') ? `REG_SZ "${custom}"` : null,
      exists: async (file) => file === custom
    })).toBe(custom)
    expect(await resolveInstalledExecutable({
      platform: 'win32',
      queryRegistry: async () => null,
      exists: async () => true
    })).toBeNull()
    expect(await resolveInstalledExecutable({ platform: 'darwin', queryRegistry: async () => `REG_SZ "${custom}"`, exists: async () => true })).toBeNull()
  })

  it('maps the automation script results and records only the pids it launched', async () => {
    const run = vi.fn(async (_script: string, _options: unknown) => JSON.stringify({ ok: true, clicked: true, launchedPids: [321] }))
    expect(await clickCheckinButton('D:\\Doubao.exe', { platform: 'win32', env: {}, runPowerShell: run })).toEqual({ ok: true, clicked: true, launchedPids: [321] })
    expect(run).toHaveBeenCalledWith(expect.stringContaining('Find-CheckinButton'), expect.objectContaining({ env: { ANTUMI_DOUBAO_EXE: 'D:\\Doubao.exe' } }))
    const script = run.mock.calls[0]?.[0] ?? ''
    expect(script).toContain('Test-ClickPointInWindow')
    expect(script).toContain('Test-CheckinName')
    expect(script).toContain('Test-DesktopLocked')
    expect(script).toContain("code = 'already-running'")

    const single = vi.fn(async () => JSON.stringify({ ok: true, clicked: true, launchedPids: 55 }))
    expect(await clickCheckinButton('D:\\Doubao.exe', { platform: 'win32', env: {}, runPowerShell: single })).toEqual({ ok: true, clicked: true, launchedPids: [55] })
    const failed = vi.fn(async () => JSON.stringify({ ok: false, code: 'button-not-found', launchedPids: [321] }))
    expect(await clickCheckinButton('D:\\Doubao.exe', { platform: 'win32', env: {}, runPowerShell: failed })).toEqual({ ok: false, code: 'button-not-found', launchedPids: [321] })
    const locked = vi.fn(async () => JSON.stringify({ ok: false, code: 'desktop-locked', launchedPids: [] }))
    expect(await clickCheckinButton('D:\\Doubao.exe', { platform: 'win32', env: {}, runPowerShell: locked })).toEqual({ ok: false, code: 'desktop-locked', launchedPids: [] })
    const throwing = vi.fn(async () => { throw new Error('timeout') })
    expect(await clickCheckinButton('D:\\Doubao.exe', { platform: 'win32', env: {}, runPowerShell: throwing })).toEqual({ ok: false, code: 'automation-failed', launchedPids: [] })
    expect(await clickCheckinButton('D:\\Doubao.exe', { platform: 'darwin', runPowerShell: run })).toEqual({ ok: false, code: 'unsupported-platform', launchedPids: [] })
  })

  it('closes only the process tree this plugin launched and never an unrelated Doubao', async () => {
    const close = vi.fn(async (_script: string, _options: unknown) => JSON.stringify({ ok: true, closed: true }))
    expect(await closeDoubaoApp([321, 321, -1, 0, 1.5], { platform: 'win32', env: {}, runPowerShell: close })).toBe(true)
    expect(close).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledWith(expect.stringContaining('ANTUMI_DOUBAO_CLOSE_PIDS'), expect.objectContaining({ env: { ANTUMI_DOUBAO_CLOSE_PIDS: '321' } }))
    const script = close.mock.calls[0]?.[0] ?? ''
    expect(script).toContain('ParentProcessId')
    expect(script).toContain('$targets.Contains')
    const unused = vi.fn(async () => JSON.stringify({ ok: true, closed: true }))
    expect(await closeDoubaoApp([], { platform: 'win32', env: {}, runPowerShell: unused })).toBe(true)
    expect(unused).not.toHaveBeenCalled()
    expect(await closeDoubaoApp([321], { platform: 'darwin', env: {}, runPowerShell: close })).toBe(false)
  })
})
