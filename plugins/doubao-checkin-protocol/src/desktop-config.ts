import { execFile } from 'node:child_process'
import { open, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'
import { z } from 'zod'
import { pluginHome, windowsSystemExe } from '../../../shared/doubao-auth.js'
import { STATIC_PROTOCOL_PARAMS } from '../../../shared/doubao-api.js'
import { doubaoDesktopDirs, listFrontendLogs } from '../../../shared/doubao-client-versions.js'

const gunzipAsync = promisify(gunzip)

// Reads the local Doubao desktop app's runtime parameters and bundled bdms.js strictly read-only.
// No version or device id is hardcoded: everything comes from the installed desktop client's own
// manifest, Local State, logs and biz.pak. Without a usable installation, signing refuses to run.

const MAX_LOG_TAIL_BYTES = 3 * 1024 * 1024
const MAX_LOG_FILES = 3
const MAX_MANIFEST_BYTES = 8 * 1024 * 1024
const MAX_BDMS_BYTES = 2 * 1024 * 1024
const REG_TIMEOUT_MS = 3_000

const DYNAMIC_PARAM_KEYS = new Set([
  ...Object.keys(STATIC_PROTOCOL_PARAMS),
  'device_id',
  'pc_version',
  'doubao_pc_version',
  'web_id',
  'tea_uuid',
  'runtime_version',
  'chromium_version',
  'fp'
])

const REQUIRED_PARAMS = ['device_id', 'pc_version', 'chromium_version', 'runtime_version', 'web_id', 'tea_uuid', 'fp'] as const

const AppManifest = z.looseObject({ version: z.string().optional() })
const LocalState = z.looseObject({
  aha: z.looseObject({
    device: z.looseObject({
      device_id: z.union([z.string(), z.number()]).optional()
    }).nullish()
  }).nullish()
})
const PakManifest = z.looseObject({
  entries: z.array(z.looseObject({ id: z.number().int(), path: z.string() })).optional()
})

export type DoubaoDesktopConfig = {
  params: Record<string, string>
  userAgent: string
  chromiumMajor: string
  pcVersion: string
  chromiumVersion: string
  sdkVersion: string
  sdkSource: string
}

export type DesktopConfigDeps = {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  home?: string
  appDir?: string
  userDataDir?: string
  logDir?: string
  bizPakPath?: string
  queryRegistry?: (key: string) => Promise<string | null>
  exists?: (file: string) => Promise<boolean>
}

export function buildDoubaoDesktopUserAgent(chromiumMajor: string, pcVersion: string): string {
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${chromiumMajor}.0.0.0 Safari/537.36 SamanthaDoubao/${pcVersion}`
}

// Orders desktop SDK versions by their numeric parts, then suffix, newest first.
function compareVersionsDesc(a: string, b: string): number {
  const partsA = a.split(/[.-]/)
  const partsB = b.split(/[.-]/)
  for (let i = 0; i < Math.max(partsA.length, partsB.length); i++) {
    const left = partsA[i] ?? ''
    const right = partsB[i] ?? ''
    if (left === right) continue
    const leftNum = /^\d+$/.test(left) ? Number(left) : null
    const rightNum = /^\d+$/.test(right) ? Number(right) : null
    if (leftNum !== null && rightNum !== null) return rightNum - leftNum
    if (leftNum !== null) return -1
    if (rightNum !== null) return 1
    return right.localeCompare(left)
  }
  return 0
}

export function pickBdmsEntry(entries: readonly { id: number; path: string }[]): { id: number; version: string } | null {
  const candidates: { id: number; version: string }[] = []
  for (const entry of entries) {
    const match = /^stable\/([^/]+)\/bdms\.js$/.exec(entry.path)
    if (match?.[1]) candidates.push({ id: entry.id, version: match[1] })
  }
  if (candidates.length === 0) return null
  candidates.sort((a, b) => compareVersionsDesc(a.version, b.version))
  return candidates[0] ?? null
}

// Parses Chromium DataPack v5 (`biz.pak`): entry id=1 is a JSON manifest mapping paths to resource
// ids. Only the header, entry table, manifest, and the single gzipped bdms.js slice are read.
export async function extractBdmsFromPak(pakPath: string): Promise<{ version: string; source: string } | null> {
  const handle = await open(pakPath, 'r').catch(() => null)
  if (!handle) return null
  try {
    const header = Buffer.alloc(12)
    const headRead = await handle.read(header, 0, 12, 0)
    if (headRead.bytesRead < 12) return null
    if (header.readUInt32LE(0) !== 5) return null
    const resourceCount = header.readUInt16LE(8)
    if (resourceCount === 0) return null
    const tableBytes = (resourceCount + 1) * 6
    const table = Buffer.alloc(tableBytes)
    const tableRead = await handle.read(table, 0, tableBytes, 12)
    if (tableRead.bytesRead < tableBytes) return null
    const slices = new Map<number, { offset: number; length: number }>()
    for (let i = 0; i < resourceCount; i++) {
      const id = table.readUInt16LE(i * 6)
      const offset = table.readUInt32LE(i * 6 + 2)
      const nextOffset = table.readUInt32LE((i + 1) * 6 + 2)
      if (nextOffset >= offset) slices.set(id, { offset, length: nextOffset - offset })
    }
    const manifestSlice = slices.get(1)
    if (!manifestSlice || manifestSlice.length === 0 || manifestSlice.length > MAX_MANIFEST_BYTES) return null
    const manifestBuf = Buffer.alloc(manifestSlice.length)
    await handle.read(manifestBuf, 0, manifestSlice.length, manifestSlice.offset)
    const manifest = PakManifest.safeParse(JSON.parse(manifestBuf.toString('utf8')))
    if (!manifest.success || !manifest.data.entries?.length) return null
    const picked = pickBdmsEntry(manifest.data.entries)
    if (!picked) return null
    const sdkSlice = slices.get(picked.id)
    if (!sdkSlice || sdkSlice.length === 0 || sdkSlice.length > MAX_BDMS_BYTES) return null
    const raw = Buffer.alloc(sdkSlice.length)
    await handle.read(raw, 0, sdkSlice.length, sdkSlice.offset)
    const unzipped = raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b ? await gunzipAsync(raw) : raw
    const source = unzipped.toString('utf8')
    if (!source.includes('window.bdms')) return null
    return { version: picked.version, source }
  } catch {
    return null
  } finally {
    await handle.close().catch(() => {})
  }
}

async function readTailUtf8(filePath: string, maxBytes: number): Promise<string | null> {
  const handle = await open(filePath, 'r').catch(() => null)
  if (!handle) return null
  try {
    const info = await handle.stat()
    const length = Math.min(info.size, maxBytes)
    if (length <= 0) return ''
    const buffer = Buffer.alloc(length)
    await handle.read(buffer, 0, length, info.size - length)
    return buffer.toString('utf8')
  } catch {
    return null
  } finally {
    await handle.close().catch(() => {})
  }
}

export async function parseParamsFromClientLogs(logDir: string, limit: number = MAX_LOG_FILES): Promise<Record<string, string>> {
  const found: Record<string, string> = {}
  const logs = await listFrontendLogs(logDir, limit)
  const urlPattern = /https:\/\/www\.doubao\.com\/[^\s"'<>\\]+/g
  for (const file of logs) {
    const tail = await readTailUtf8(file.full, MAX_LOG_TAIL_BYTES)
    if (!tail) continue
    const normalized = tail.replace(/\\u0026/g, '&')
    for (const match of normalized.matchAll(urlPattern)) {
      const urlText = match[0]
      if (!urlText.includes(`aid=${STATIC_PROTOCOL_PARAMS.aid}`)) continue
      let parsed: URL
      try {
        parsed = new URL(urlText)
      } catch {
        continue
      }
      for (const key of DYNAMIC_PARAM_KEYS) {
        if (!(key in found)) {
          const value = parsed.searchParams.get(key)
          if (value) found[key] = value
        }
      }
      if (REQUIRED_PARAMS.every((key) => key in found)) return found
    }
  }
  return found
}

function queryRegistry(key: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(windowsSystemExe('reg.exe', env), ['query', key, '/ve'], { encoding: 'utf8', windowsHide: true, timeout: REG_TIMEOUT_MS }, (error, stdout) => {
      resolve(error ? null : stdout)
    })
  })
}

function parseRegistryExecutable(output: string): string | null {
  const match = /\bREG_(?:EXPAND_)?SZ\s+(.+)$/m.exec(output)
  if (!match) return null
  const command = match[1]!.trim()
  const quoted = /^"([^"]+)"/.exec(command)
  if (quoted) return quoted[1]!
  const bare = /^(\S+)/.exec(command)
  return bare ? bare[1]! : null
}

// Custom installs keep biz.pak beside the executable registered for the doubaoapp scheme.
async function findRegisteredAppDir(env: NodeJS.ProcessEnv, deps: DesktopConfigDeps): Promise<string | null> {
  const query = deps.queryRegistry ?? ((key) => queryRegistry(key, env))
  const exists = deps.exists ?? (async (file: string) => stat(file).then(() => true, () => false))
  for (const key of ['HKCR\\doubaoapp\\shell\\open\\command', 'HKCU\\Software\\Classes\\doubaoapp\\shell\\open\\command', 'HKLM\\Software\\Classes\\doubaoapp\\shell\\open\\command']) {
    const output = await query(key).catch(() => null)
    const executable = output ? parseRegistryExecutable(output) : null
    if (!executable || !(await exists(executable))) continue
    const dir = path.win32.dirname(executable)
    if (await exists(path.win32.join(dir, 'local_webcontents', 'biz', 'biz.pak'))) return dir
  }
  return null
}

export async function resolveDoubaoDesktopConfig(deps: DesktopConfigDeps = {}): Promise<DoubaoDesktopConfig | null> {
  const platform = deps.platform ?? process.platform
  if (platform !== 'win32') return null
  const env = deps.env ?? process.env
  const dirs = doubaoDesktopDirs(env, platform, deps.home ?? pluginHome(env))
  if (!dirs) return null
  let appDir = deps.appDir ?? dirs.appDir
  const userDataDir = deps.userDataDir ?? dirs.userDataDir
  const logDir = deps.logDir ?? dirs.logDir
  let bizPakPath = deps.bizPakPath ?? path.win32.join(appDir, 'local_webcontents', 'biz', 'biz.pak')
  const exists = deps.exists ?? (async (file: string) => stat(file).then(() => true, () => false))
  let sdk = await extractBdmsFromPak(bizPakPath)
  if (!sdk && deps.appDir === undefined && deps.bizPakPath === undefined) {
    const customAppDir = await findRegisteredAppDir(env, deps)
    if (customAppDir && customAppDir !== appDir) {
      appDir = customAppDir
      bizPakPath = path.win32.join(customAppDir, 'local_webcontents', 'biz', 'biz.pak')
      sdk = await extractBdmsFromPak(bizPakPath)
    }
  }
  if (!sdk) return null

  const [manifestRaw, lastVersionRaw, localStateRaw, logParams] = await Promise.all([
    readFile(path.join(appDir, 'manifest.json'), 'utf8').catch(() => null),
    readFile(path.join(userDataDir, 'Last Version'), 'utf8').catch(() => null),
    readFile(path.join(userDataDir, 'Local State'), 'utf8').catch(() => null),
    parseParamsFromClientLogs(logDir)
  ])
  const params: Record<string, string> = { ...STATIC_PROTOCOL_PARAMS }
  if (manifestRaw) {
    try {
      const parsed = AppManifest.safeParse(JSON.parse(manifestRaw))
      const version = parsed.success ? parsed.data.version?.trim() : undefined
      if (version && /^\d+(\.\d+)+$/.test(version)) {
        params.pc_version = version
        params.doubao_pc_version = version
      }
    } catch {
      // Malformed manifest: the log's pc_version may still be usable.
    }
  }
  if (lastVersionRaw) {
    const trimmed = lastVersionRaw.trim()
    if (/^\d+\.\d+\.\d+\.\d+$/.test(trimmed)) params.chromium_version = trimmed
  }
  if (localStateRaw) {
    try {
      const parsed = LocalState.safeParse(JSON.parse(localStateRaw))
      const rawDid = parsed.success ? parsed.data.aha?.device?.device_id : undefined
      const did = rawDid !== undefined ? String(rawDid).trim() : ''
      if (/^\d+$/.test(did)) params.device_id = did
    } catch {
      // Malformed Local State: log params remain.
    }
  }
  for (const [key, value] of Object.entries(logParams)) {
    if (DYNAMIC_PARAM_KEYS.has(key) && value) params[key] = value
  }
  for (const key of REQUIRED_PARAMS) {
    if (!params[key]) return null
  }
  if (!/^\d+$/.test(params.device_id!)) return null
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(params.chromium_version!)) return null
  const pcVersion = params.pc_version!
  const chromiumVersion = params.chromium_version!
  const chromiumMajor = chromiumVersion.split('.')[0]!
  return {
    params,
    userAgent: buildDoubaoDesktopUserAgent(chromiumMajor, pcVersion),
    chromiumMajor,
    pcVersion,
    chromiumVersion,
    sdkVersion: sdk.version,
    sdkSource: sdk.source
  }
}
