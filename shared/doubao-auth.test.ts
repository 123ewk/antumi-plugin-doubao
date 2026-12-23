import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  deviceEntropy,
  hasDoubaoCredentials,
  parseCookieJar,
  parseDeviceId,
  readDoubaoCliSession,
  sessionEntropy,
  unprotectDcsw1
} from './doubao-auth.js'

let dir: string

beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'antumi-doubao-plugin-auth-'))
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

function align4(buf: Buffer): Buffer {
  const pad = (4 - (buf.length % 4)) % 4
  return pad === 0 ? buf : Buffer.concat([buf, Buffer.alloc(pad)])
}

function encodeField(text: string): Buffer {
  const body = Buffer.from(text, 'ascii')
  const len = Buffer.alloc(4)
  len.writeUInt32LE(body.length, 0)
  return align4(Buffer.concat([len, body]))
}

function writeLogin(root: string, userId: string, deviceId: string, token = 'sess-1'): void {
  mkdirSync(path.join(root, userId), { recursive: true })
  writeFileSync(path.join(root, 'account'), JSON.stringify({ format: 1, user_id: userId }))
  const devicePlain = Buffer.concat([Buffer.alloc(8), encodeField(deviceId)])
  const sessionPlain = Buffer.concat([
    Buffer.alloc(4),
    encodeField('sessionid'),
    encodeField(token),
    encodeField('.doubao.com'),
    encodeField('ttwid'),
    encodeField('tw-1'),
    encodeField('.doubao.com')
  ])
  writeFileSync(path.join(root, 'device'), Buffer.concat([Buffer.from('DCSW1'), devicePlain]))
  writeFileSync(path.join(root, userId, 'session'), Buffer.concat([Buffer.from('DCSW1'), sessionPlain]))
}

describe('Doubao CLI sign-in reading', () => {
  it('parses aligned device and cookie payloads and rejects non-DCSW1 containers', async () => {
    expect(parseDeviceId(Buffer.concat([Buffer.alloc(8), encodeField('2125777949191200')]))).toBe('2125777949191200')
    const cookies = parseCookieJar(Buffer.concat([
      Buffer.alloc(4),
      encodeField('sessionid'),
      encodeField('tok-abc'),
      encodeField('.doubao.com')
    ]))
    expect(cookies).toEqual({ sessionid: 'tok-abc' })
    await expect(unprotectDcsw1(Buffer.from('NOPE'), 'e', async (c) => c)).rejects.toThrow()
  })

  it('decrypts the Windows CLI session through an injected unprotect and is unsupported elsewhere', async () => {
    const root = path.join(dir, 'login')
    writeLogin(root, '1000012345', '2000098765')
    expect(await hasDoubaoCredentials({ platform: 'win32', loginRoot: root })).toBe(true)
    expect(await hasDoubaoCredentials({ platform: 'win32', loginRoot: path.join(dir, 'missing') })).toBe(false)
    expect(await hasDoubaoCredentials({ platform: 'darwin', loginRoot: root })).toBeNull()
    const entropies: string[] = []
    const session = await readDoubaoCliSession({
      platform: 'win32',
      loginRoot: root,
      unprotect: async (cipher, entropy) => {
        entropies.push(entropy)
        return cipher
      }
    })
    expect(entropies).toEqual([deviceEntropy(), sessionEntropy('2000098765', '1000012345')])
    expect(session).toMatchObject({ userId: '1000012345', deviceId: '2000098765', sessionToken: 'sess-1' })
    expect(await readDoubaoCliSession({ platform: 'darwin', loginRoot: root })).toBe('unsupported-sign-in')
  })
})
