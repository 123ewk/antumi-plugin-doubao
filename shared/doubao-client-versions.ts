import { open, readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { pluginHome, pluginLocalAppData } from './doubao-auth.js'

// Reads the local Doubao desktop client's dynamic protocol versions (and provides its usual
// directory layout). No version is hardcoded: values come from the installed client's manifest and
// newest frontend log query string. No device identity or SDK is read here.

const MAX_LOG_TAIL_BYTES = 512 * 1024
const MAX_LOG_FILES = 3
export const DOUBAO_SCHEME = 'doubaoapp'

const Version = /^\d+(?:\.\d+)+$/
const AppManifest = z.looseObject({ version: z.string().optional() })

export type DoubaoDesktopDirs = {
  baseDir: string
  userDataDir: string
  appDir: string
  logDir: string
  bizPakPath: string
}

export type DoubaoClientVersions = {
  pcVersion: string
  runtimeVersion: string
}

export type DoubaoClientDeps = {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  home?: string
  appDir?: string
  logDir?: string
  userDataDir?: string
}

export function doubaoDesktopDirs(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = pluginHome(env)
): DoubaoDesktopDirs | null {
  const base = pluginLocalAppData(env, platform, home)
  if (!base) return null
  const appDir = path.win32.join(base, 'Doubao', 'Application', 'app')
  const userDataDir = path.win32.join(base, 'Doubao', 'User Data')
  return {
    baseDir: path.win32.join(base, 'Doubao'),
    userDataDir,
    appDir,
    logDir: path.win32.join(userDataDir, 'sdk_storage', 'log'),
    bizPakPath: path.win32.join(appDir, 'local_webcontents', 'biz', 'biz.pak')
  }
}

function paramFromText(text: string, name: string): string | null {
  const match = new RegExp(`[?&]${name}=(\\d[^&"'\\s<]*)`).exec(text)
  const value = match?.[1]
  return value && Version.test(value) ? value : null
}

async function readTail(file: string, maxBytes: number = MAX_LOG_TAIL_BYTES): Promise<string | null> {
  const info = await stat(file).catch(() => null)
  if (!info) return null
  const handle = await open(file, 'r').catch(() => null)
  if (!handle) return null
  try {
    const length = Math.min(maxBytes, info.size)
    if (length <= 0) return ''
    const buffer = Buffer.alloc(length)
    await handle.read(buffer, 0, length, info.size - length)
    return buffer.toString('utf8')
  } finally {
    await handle.close().catch(() => {})
  }
}

export type DoubaoFrontendLogs = {
  files: Array<{ full: string; mtimeMs: number; size: number }>
}

export async function listFrontendLogs(logDir: string, limit: number = MAX_LOG_FILES): Promise<DoubaoFrontendLogs['files']> {
  const names = (await readdir(logDir).catch(() => []))
    .filter((name) => name.startsWith('saman_frontend_') && name.endsWith('.log'))
  const logs = (await Promise.all(names.map(async (name) => {
    const full = path.join(logDir, name)
    const info = await stat(full).catch(() => null)
    return info ? { full, mtimeMs: info.mtimeMs, size: info.size } : null
  }))).filter((entry): entry is NonNullable<typeof entry> => entry !== null)
  return logs.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, limit)
}

// null when the desktop client is not installed or has never been opened with a usable log.
export async function resolveDoubaoClientVersions(deps: DoubaoClientDeps = {}): Promise<DoubaoClientVersions | null> {
  const platform = deps.platform ?? process.platform
  if (platform !== 'win32') return null
  const dirs = doubaoDesktopDirs(deps.env ?? process.env, platform, deps.home ?? pluginHome(deps.env ?? process.env))
  if (!dirs) return null
  const appDir = deps.appDir ?? dirs.appDir
  const logDir = deps.logDir ?? dirs.logDir
  const manifestPath = path.join(appDir, 'manifest.json')
  let pcVersion: string | null = null
  const manifestRaw = await readFile(manifestPath, 'utf8').catch(() => null)
  if (manifestRaw) {
    try {
      const parsed = AppManifest.safeParse(JSON.parse(manifestRaw))
      const version = parsed.success ? parsed.data.version?.trim() : undefined
      if (version && Version.test(version)) pcVersion = version
    } catch {
      // Malformed manifest: try the log's pc_version below.
    }
  }
  let runtimeVersion: string | null = null
  for (const entry of await listFrontendLogs(logDir)) {
    const tail = await readTail(entry.full)
    if (!tail) continue
    runtimeVersion ??= paramFromText(tail, 'runtime_version')
    pcVersion ??= paramFromText(tail, 'pc_version')
    if (runtimeVersion && pcVersion) break
  }
  return pcVersion && runtimeVersion ? { pcVersion, runtimeVersion } : null
}
