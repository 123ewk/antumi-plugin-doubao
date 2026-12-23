import { describe, expect, it, vi } from 'vitest'
import {
  clickCheckinButton,
  closeDoubaoApp,
  hasRunningWithoutAccessibility,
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

  it('detects a running Doubao started without the accessibility flag', () => {
    expect(hasRunningWithoutAccessibility([{ processId: 1, commandLine: '"C:\\Doubao.exe"' }])).toBe(true)
    expect(hasRunningWithoutAccessibility([{ processId: 1, commandLine: '"C:\\Doubao.exe" --force-renderer-accessibility' }])).toBe(false)
    expect(hasRunningWithoutAccessibility([])).toBe(false)
  })

  it('maps the automation script results and closes through the helper', async () => {
    const run = vi.fn(async () => JSON.stringify({ ok: true, clicked: true }))
    expect(await clickCheckinButton('D:\\Doubao.exe', { platform: 'win32', env: {}, runPowerShell: run })).toEqual({ ok: true, clicked: true })
    expect(run).toHaveBeenCalledWith(expect.stringContaining('Find-CheckinButton'), expect.objectContaining({ env: { ANTUMI_DOUBAO_EXE: 'D:\\Doubao.exe' } }))
    const failed = vi.fn(async () => JSON.stringify({ ok: false, code: 'button-not-found' }))
    expect(await clickCheckinButton('D:\\Doubao.exe', { platform: 'win32', env: {}, runPowerShell: failed })).toEqual({ ok: false, code: 'button-not-found' })
    const throwing = vi.fn(async () => { throw new Error('timeout') })
    expect(await clickCheckinButton('D:\\Doubao.exe', { platform: 'win32', env: {}, runPowerShell: throwing })).toEqual({ ok: false, code: 'automation-failed' })
    expect(await clickCheckinButton('D:\\Doubao.exe', { platform: 'darwin', runPowerShell: run })).toEqual({ ok: false, code: 'unsupported-platform' })
    const close = vi.fn(async () => JSON.stringify({ ok: true, closed: true }))
    expect(await closeDoubaoApp({ platform: 'win32', env: {}, runPowerShell: close })).toBe(true)
    expect(await closeDoubaoApp({ platform: 'darwin', env: {}, runPowerShell: close })).toBe(false)
  })
})
