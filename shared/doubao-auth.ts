import { execFile } from 'node:child_process'
import { access, readdir, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { z } from 'zod'

// Reads the local Doubao CLI sign-in read-only. Windows stores it under
// %LOCALAPPDATA%\doubao_cli\doubao-cli-pc-login as `DCSW1` + Windows DPAPI ciphertext. Decrypted
// cookies stay in memory for this call only and are never written, logged, or returned to the host.

const CLI_AID = '1072024'
const DCSW1_PREFIX = Buffer.from('DCSW1', 'ascii')
const DPAPI_TIMEOUT_MS = 10_000
const DPAPI_MAX_BUFFER = 2 * 1024 * 1024

const AccountMeta = z.looseObject({
  user_id: z.union([z.string(), z.number()]).transform((value) => String(value).trim()).optional()
})

export type DoubaoCliSession = {
  userId: string
  deviceId: string
  cookies: Record<string, string>
  cookieHeader: string
  sessionToken: string
}

export type Unprotect = (cipher: Buffer, entropy: string) => Promise<Buffer>

export type DoubaoAuthDeps = {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  home?: string
  loginRoot?: string
  unprotect?: Unprotect
}

export function pluginHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.USERPROFILE || env.HOME || os.homedir()
}

export function pluginLocalAppData(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, home: string = pluginHome(env)): string | null {
  if (platform !== 'win32') return null
  return env.LOCALAPPDATA || path.win32.join(home, 'AppData', 'Local')
}

export function doubaoCliLoginRoot(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = pluginHome(env)
): string {
  const base = pluginLocalAppData(env, platform, home) ?? path.join(home, 'AppData', 'Local')
  return platform === 'win32' ? path.win32.join(base, 'doubao_cli', 'doubao-cli-pc-login') : path.join(base, 'doubao_cli', 'doubao-cli-pc-login')
}

export function windowsPowerShell(env: NodeJS.ProcessEnv = process.env): string {
  const root = env.SYSTEMROOT || env.SystemRoot || env.WINDIR
  return root ? path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'powershell.exe'
}

export function windowsSystemExe(name: string, env: NodeJS.ProcessEnv = process.env): string {
  const root = env.SYSTEMROOT || env.SystemRoot || env.WINDIR
  return root ? path.win32.join(root, 'System32', name) : name
}

export function deviceEntropy(aid = CLI_AID): string {
  return JSON.stringify({
    aid,
    environment: 'production',
    format: 1,
    product: 'doubao-cli',
    purpose: 'cli-device-identity',
    scope: 'doubao-cli-pc-login'
  })
}

export function sessionEntropy(deviceId: string, userId: string, aid = CLI_AID): string {
  return JSON.stringify({
    aid,
    did: deviceId,
    environment: 'production',
    format: 1,
    iid: '',
    product: 'doubao-cli',
    scope: 'doubao-cli-pc-login',
    user_id: userId
  })
}

export function unprotectDcsw1(raw: Buffer, entropy: string, unprotect: Unprotect): Promise<Buffer> {
  if (raw.length <= DCSW1_PREFIX.length || !raw.subarray(0, DCSW1_PREFIX.length).equals(DCSW1_PREFIX)) {
    return Promise.reject(new Error('Invalid Doubao CLI credential container'))
  }
  return unprotect(raw.subarray(DCSW1_PREFIX.length), entropy)
}

// Decrypted `device` payload: u32 totalLen, u32 fieldCount, then 4-byte aligned length-prefixed
// ASCII fields; the first field is the CLI device id (`did`).
export function parseDeviceId(plain: Buffer): string {
  let offset = 8
  const items: string[] = []
  while (offset + 4 <= plain.length && items.length < 4) {
    const len = plain.readUInt32LE(offset)
    offset += 4
    if (len === 0 || len > 128 || offset + len > plain.length) break
    items.push(plain.subarray(offset, offset + len).toString('ascii'))
    offset += (len + 3) & ~3
  }
  const deviceId = items[0]?.trim() ?? ''
  if (!/^\d+$/.test(deviceId)) throw new Error('Unable to parse Doubao CLI device id')
  return deviceId
}

function isPrintableAscii(buf: Buffer): boolean {
  for (let i = 0; i < buf.length; i++) {
    const code = buf[i]!
    if (code < 32 || code >= 127) return false
  }
  return true
}

// Decrypted `session` payload: 4-byte aligned (name, value, domain) records.
export function parseCookieJar(plain: Buffer): Record<string, string> {
  const cookies: Record<string, string> = {}
  let i = 0
  const n = plain.length
  while (i + 4 <= n) {
    const nameLen = plain.readUInt32LE(i)
    if (nameLen >= 1 && nameLen <= 40 && i + 4 + nameLen <= n) {
      const nameBuf = plain.subarray(i + 4, i + 4 + nameLen)
      const name = nameBuf.toString('ascii')
      if (/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(name)) {
        const j = i + 4 + ((nameLen + 3) & ~3)
        if (j + 4 <= n) {
          const valLen = plain.readUInt32LE(j)
          if (valLen <= 4096 && j + 4 + valLen <= n) {
            const valBuf = plain.subarray(j + 4, j + 4 + valLen)
            if (valLen === 0 || isPrintableAscii(valBuf)) {
              const k = j + 4 + ((valLen + 3) & ~3)
              if (k + 4 <= n) {
                const domLen = plain.readUInt32LE(k)
                if (domLen >= 1 && domLen <= 64 && k + 4 + domLen <= n) {
                  const domBuf = plain.subarray(k + 4, k + 4 + domLen)
                  if (domBuf.includes(46) && isPrintableAscii(domBuf)) {
                    if (!(name in cookies)) cookies[name] = valBuf.toString('ascii')
                    i = k + 4 + ((domLen + 3) & ~3)
                    continue
                  }
                }
              }
            }
          }
        }
      }
    }
    i += 1
  }
  return cookies
}

const DPAPI_PS_SCRIPT = [
  'Add-Type -AssemblyName System.Security',
  '$payload = [Console]::In.ReadToEnd() | ConvertFrom-Json',
  '$cipher = [Convert]::FromBase64String($payload.c)',
  '$entropy = [System.Text.Encoding]::UTF8.GetBytes($payload.e)',
  '$plain = [System.Security.Cryptography.ProtectedData]::Unprotect($cipher, $entropy, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '[Console]::Out.Write([Convert]::ToBase64String($plain))'
].join('; ')

// Runs .NET ProtectedData::Unprotect in a short-lived PowerShell child with ciphertext and entropy
// over stdin (never argv). No native Node module is needed.
export function dpapiUnprotectWindows(cipher: Buffer, entropy: string, env: NodeJS.ProcessEnv = process.env): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      windowsPowerShell(env),
      ['-NoProfile', '-NonInteractive', '-Command', DPAPI_PS_SCRIPT],
      { encoding: 'utf8', windowsHide: true, timeout: DPAPI_TIMEOUT_MS, maxBuffer: DPAPI_MAX_BUFFER },
      (error, stdout) => {
        if (error) {
          reject(new Error('Windows DPAPI decryption failed'))
          return
        }
        const trimmed = stdout.trim()
        if (!trimmed) {
          reject(new Error('Windows DPAPI returned empty output'))
          return
        }
        resolve(Buffer.from(trimmed, 'base64'))
      }
    )
    child.stdin?.on('error', () => {})
    child.stdin?.end(JSON.stringify({ c: cipher.toString('base64'), e: entropy }))
  })
}

async function fileExists(target: string): Promise<boolean> {
  try {
    await access(target)
    return true
  } catch {
    return false
  }
}

export async function resolveActiveDoubaoUserId(loginRoot: string): Promise<string | null> {
  const rawAccount = await readFile(path.join(loginRoot, 'account'), 'utf8').catch(() => null)
  if (rawAccount !== null) {
    try {
      const parsed = AccountMeta.safeParse(JSON.parse(rawAccount))
      const uid = parsed.success ? parsed.data.user_id : undefined
      if (uid && /^\d+$/.test(uid) && await fileExists(path.join(loginRoot, uid, 'session'))) {
        return uid
      }
    } catch {
      // Malformed metadata: fall back to the unique session directory.
    }
  }
  const entries = await readdir(loginRoot, { withFileTypes: true }).catch(() => [])
  const candidates: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue
    if (await fileExists(path.join(loginRoot, entry.name, 'session'))) candidates.push(entry.name)
  }
  return candidates.length === 1 ? candidates[0]! : null
}

export async function readDoubaoCliSession(deps: DoubaoAuthDeps = {}): Promise<DoubaoCliSession | 'unsupported-sign-in' | null> {
  const platform = deps.platform ?? process.platform
  if (platform !== 'win32') return 'unsupported-sign-in'
  const env = deps.env ?? process.env
  const root = deps.loginRoot ?? doubaoCliLoginRoot(env, platform, deps.home ?? pluginHome(env))
  const userId = await resolveActiveDoubaoUserId(root)
  if (!userId) return null
  const [deviceRaw, sessionRaw] = await Promise.all([
    readFile(path.join(root, 'device')).catch(() => null),
    readFile(path.join(root, userId, 'session')).catch(() => null)
  ])
  if (!deviceRaw || !sessionRaw) return null
  const unprotect = deps.unprotect ?? ((cipher, entropy) => dpapiUnprotectWindows(cipher, entropy, env))
  const devicePlain = await unprotectDcsw1(deviceRaw, deviceEntropy(), unprotect)
  const deviceId = parseDeviceId(devicePlain)
  const sessionPlain = await unprotectDcsw1(sessionRaw, sessionEntropy(deviceId, userId), unprotect)
  const cookies = parseCookieJar(sessionPlain)
  const sessionToken = cookies.sessionid || cookies.sessionid_ss || ''
  if (!sessionToken) return null
  const cookieHeader = Object.entries(cookies).map(([name, value]) => `${name}=${value}`).join('; ')
  return { userId, deviceId, cookies, cookieHeader, sessionToken }
}

export function hasDoubaoCredentials(deps: Pick<DoubaoAuthDeps, 'platform' | 'env' | 'home' | 'loginRoot'> = {}): Promise<boolean | null> {
  const platform = deps.platform ?? process.platform
  if (platform !== 'win32') return Promise.resolve(null)
  const env = deps.env ?? process.env
  const root = deps.loginRoot ?? doubaoCliLoginRoot(env, platform, deps.home ?? pluginHome(env))
  return resolveActiveDoubaoUserId(root).then((uid) => uid !== null)
}
