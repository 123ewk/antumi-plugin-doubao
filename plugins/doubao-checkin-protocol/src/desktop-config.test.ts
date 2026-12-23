import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { extractBdmsFromPak, pickBdmsEntry, resolveDoubaoDesktopConfig } from './desktop-config.js'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'antumi-doubao-plugin-desktop-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function buildDataPackV5(resources: Array<{ id: number; data: Buffer }>): Buffer {
  const header = Buffer.alloc(12)
  header.writeUInt32LE(5, 0)
  header.writeUInt16LE(resources.length, 8)
  const tableLen = (resources.length + 1) * 6
  const table = Buffer.alloc(tableLen)
  let offset = 12 + tableLen
  for (let i = 0; i < resources.length; i++) {
    const entry = resources[i]!
    table.writeUInt16LE(entry.id, i * 6)
    table.writeUInt32LE(offset, i * 6 + 2)
    offset += entry.data.length
  }
  table.writeUInt16LE(0, resources.length * 6)
  table.writeUInt32LE(offset, resources.length * 6 + 2)
  return Buffer.concat([header, table, ...resources.map((entry) => entry.data)])
}

function setupDesktop(options: { logParams?: string; manifestVersion?: string | null } = {}): {
  appDir: string
  userDataDir: string
  logDir: string
  bizPakPath: string
} {
  const base = path.join(dir, 'local')
  const appDir = path.join(base, 'Doubao', 'Application', 'app')
  const userDataDir = path.join(base, 'Doubao', 'User Data')
  const logDir = path.join(userDataDir, 'sdk_storage', 'log')
  mkdirSync(path.join(appDir, 'local_webcontents', 'biz'), { recursive: true })
  mkdirSync(logDir, { recursive: true })
  if (options.manifestVersion !== null) {
    writeFileSync(path.join(appDir, 'manifest.json'), JSON.stringify({ version: options.manifestVersion ?? '3.2.1' }))
  }
  writeFileSync(path.join(userDataDir, 'Last Version'), '999.0.1.2')
  writeFileSync(path.join(userDataDir, 'Local State'), JSON.stringify({ aha: { device: { device_id: '1234567890123456' } } }))
  const params = options.logParams ?? 'aid=582478&device_id=1234567890123456&pc_version=3.2.1&doubao_pc_version=3.2.1&web_id=9876543210123456&tea_uuid=2234567890123456&fp=verify_1234567890123456&runtime_version=7.7.7&chromium_version=999.0.1.2'
  writeFileSync(path.join(logDir, 'saman_frontend_2026.0122.0.log'), `GET https://www.doubao.com/alice/user/launch?${params}`)
  const manifest = Buffer.from(JSON.stringify({ entries: [
    { id: 2, path: 'stable/1.0.1.20-alpha.08/bdms.js' },
    { id: 3, path: 'stable/1.2.0/bdms.js' }
  ] }))
  const pak = buildDataPackV5([
    { id: 1, data: manifest },
    { id: 2, data: gzipSync(Buffer.from('window.bdms={init(){}};/* old */')) },
    { id: 3, data: gzipSync(Buffer.from('window.bdms={init(){}};/* newer */')) }
  ])
  const bizPakPath = path.join(appDir, 'local_webcontents', 'biz', 'biz.pak')
  writeFileSync(bizPakPath, pak)
  return { appDir, userDataDir, logDir, bizPakPath }
}

describe('Doubao desktop config discovery', () => {
  it('reads the newest bdms entry from biz.pak and picks the highest version without a preferred constant', async () => {
    const { appDir, userDataDir, logDir, bizPakPath } = setupDesktop()
    const sdk = await extractBdmsFromPak(bizPakPath)
    expect(sdk).toMatchObject({ version: '1.2.0' })
    expect(sdk?.source).toContain('newer')
    expect(pickBdmsEntry([{ id: 1, path: 'stable/2.10.0/bdms.js' }, { id: 2, path: 'stable/2.9.9/bdms.js' }])?.version).toBe('2.10.0')
    const config = await resolveDoubaoDesktopConfig({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\test\\AppData\\Local' }, appDir, userDataDir, logDir, bizPakPath, queryRegistry: async () => null })
    expect(config).not.toBeNull()
    expect(config).toMatchObject({ pcVersion: '3.2.1', chromiumVersion: '999.0.1.2', chromiumMajor: '999', sdkVersion: '1.2.0' })
    expect(config?.userAgent).toContain('Chrome/999.0.0.0')
    expect(config?.userAgent).toContain('SamanthaDoubao/3.2.1')
    expect(config?.params.web_id).toBe('9876543210123456')
    expect(config?.params.runtime_version).toBe('7.7.7')
    expect(config?.params.fp).toBe('verify_1234567890123456')
  })

  it('refuses to sign when a required desktop parameter is missing instead of using a hardcoded fallback', async () => {
    const { appDir, userDataDir, logDir, bizPakPath } = setupDesktop({ logParams: 'aid=582478&device_id=1234567890123456&pc_version=3.2.1&runtime_version=7.7.7' })
    expect(await resolveDoubaoDesktopConfig({ platform: 'win32', env: { LOCALAPPDATA: 'C:\\Users\\test\\AppData\\Local' }, appDir, userDataDir, logDir, bizPakPath, queryRegistry: async () => null })).toBeNull()
  })
})
