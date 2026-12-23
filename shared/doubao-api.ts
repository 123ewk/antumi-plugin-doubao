import { randomUUID } from 'node:crypto'
import { DoubaoError, authCodeError, normalizeCode } from './doubao-errors.js'

export const DOUBAO_ORIGIN = 'https://www.doubao.com'
export const DOUBAO_AID = '582478'

// Static protocol parameters that identify the Doubao web/desktop endpoints. These are API contract
// constants, not install paths, versions, or device identity.
export const STATIC_PROTOCOL_PARAMS: Readonly<Record<string, string>> = {
  version_code: '20800',
  language: 'zh',
  device_platform: 'web',
  doubao_device_platform: 'desktop',
  aid: DOUBAO_AID,
  os: 'windows',
  real_aid: DOUBAO_AID,
  pkg_type: 'release_version',
  region: 'CN',
  sys_region: 'CN',
  samantha_web: '1',
  web_platform: 'desktop',
  'use-olympus-account': '1',
  runtime: 'web',
  client_platform: 'pc_client',
  channel: 'win'
}

export type DoubaoHttpDeps = {
  fetchImpl?: typeof fetch
}

export function buildDoubaoRequestParams(cliDeviceId: string, extra: Record<string, string> = {}): Record<string, string> {
  return { ...STATIC_PROTOCOL_PARAMS, ...extra, device_id: cliDeviceId }
}

export function buildDoubaoHeaders(
  cookieHeader: string,
  options: { userAgent?: string; chromiumMajor?: string } = {}
): Record<string, string> {
  const headers: Record<string, string> = {
    Cookie: cookieHeader,
    'User-Agent': options.userAgent ?? 'Mozilla/5.0',
    Referer: `${DOUBAO_ORIGIN}/`,
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9',
    'Content-Type': 'application/json',
    'Agw-Js-Conv': 'str'
  }
  if (options.chromiumMajor) {
    headers['sec-ch-ua'] = `"Chromium";v="${options.chromiumMajor}", "Not.A/Brand";v="8"`
    headers['sec-ch-ua-mobile'] = '?0'
    headers['sec-ch-ua-platform'] = '"Windows"'
    headers['sec-fetch-dest'] = 'empty'
    headers['sec-fetch-mode'] = 'cors'
    headers['sec-fetch-site'] = 'cross-site'
  }
  return headers
}

export function buildDoubaoUrl(route: string, params: Record<string, string>, extraQuery: Record<string, string> = {}): string {
  const query = new URLSearchParams({ ...params, web_tab_id: randomUUID(), ...extraQuery })
  return `${DOUBAO_ORIGIN}${route}?${query.toString()}`
}

export function combineSignals(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal ? AbortSignal.any([timeout, signal]) : timeout
}

export async function doubaoPost(
  url: string,
  headers: Record<string, string>,
  body: string,
  signal: AbortSignal,
  deps: DoubaoHttpDeps = {}
): Promise<Response> {
  const fetchImpl = deps.fetchImpl ?? fetch
  try {
    return await fetchImpl(url, { method: 'POST', headers, body, signal })
  } catch (error) {
    if (signal.aborted) throw new DoubaoError('network', '豆包请求已取消或超时')
    throw new DoubaoError('network', '连不上豆包服务')
  }
}

export async function readDoubaoEnvelope(response: Response): Promise<Record<string, unknown>> {
  if (response.status === 401 || response.status === 403) {
    throw new DoubaoError('auth-expired', `豆包登录已过期（HTTP ${response.status}）`, { httpStatus: response.status })
  }
  if (response.status < 200 || response.status >= 300) {
    throw new DoubaoError('http', `豆包接口返回 HTTP ${response.status}`, { httpStatus: response.status })
  }
  const parsed = await response.json().catch(() => null)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new DoubaoError('invalid', '豆包回答无法识别')
  }
  const data = parsed as Record<string, unknown>
  const code = normalizeCode(data.code as number | string | undefined)
  const auth = authCodeError(code)
  if (auth) throw auth
  return data
}

export async function requireOkCode(response: Response, failureMessage: string): Promise<Record<string, unknown>> {
  const envelope = await readDoubaoEnvelope(response)
  const code = normalizeCode(envelope.code as number | string | undefined)
  if (code !== 0) {
    throw new DoubaoError('http', failureMessage, code !== null ? { serviceCode: code } : {})
  }
  return envelope
}
