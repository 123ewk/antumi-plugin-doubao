import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resolveDoubaoClientVersions } from './doubao-client-versions.js'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'antumi-doubao-plugin-versions-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function setup(manifestVersion: string | null, logText: string): { appDir: string; logDir: string } {
  const appDir = path.join(dir, 'Application', 'app')
  const logDir = path.join(dir, 'User Data', 'sdk_storage', 'log')
  mkdirSync(appDir, { recursive: true })
  mkdirSync(logDir, { recursive: true })
  if (manifestVersion !== null) writeFileSync(path.join(appDir, 'manifest.json'), JSON.stringify({ version: manifestVersion }))
  writeFileSync(path.join(logDir, 'saman_frontend_2026.0122.0.log'), logText)
  return { appDir, logDir }
}

describe('Doubao desktop dynamic protocol versions', () => {
  it('reads pc_version from the manifest and runtime_version from the newest frontend log', async () => {
    const { appDir, logDir } = setup('4.5.6', 'GET https://www.doubao.com/alice/user/launch?aid=582478&pc_version=4.5.6&runtime_version=7.8.9&x=1')
    expect(await resolveDoubaoClientVersions({ platform: 'win32', appDir, logDir })).toEqual({ pcVersion: '4.5.6', runtimeVersion: '7.8.9' })
  })

  it('falls back to the log pc_version, rejects missing values, and never guesses a version', async () => {
    const { appDir, logDir } = setup(null, '?pc_version=1.2.3&runtime_version=2.3.4')
    expect(await resolveDoubaoClientVersions({ platform: 'win32', appDir, logDir })).toEqual({ pcVersion: '1.2.3', runtimeVersion: '2.3.4' })
    const missing = setup(null, '?pc_version=1.2.3')
    expect(await resolveDoubaoClientVersions({ platform: 'win32', appDir: missing.appDir, logDir: missing.logDir })).toBeNull()
    expect(await resolveDoubaoClientVersions({ platform: 'darwin', appDir, logDir })).toBeNull()
  })
})
