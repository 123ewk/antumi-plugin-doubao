export type DoubaoErrorKind = 'auth-expired' | 'network' | 'http' | 'invalid'

export class DoubaoError extends Error {
  constructor(
    readonly kind: DoubaoErrorKind,
    message: string,
    readonly details: { httpStatus?: number; serviceCode?: number } = {}
  ) {
    super(message)
    this.name = 'DoubaoError'
  }
}

// Business codes meaning the CLI sign-in is no longer accepted.
export const SIGNED_OUT_CODES = new Set([10003, 100001, 100005, 710010101])

export function normalizeCode(code: number | string | undefined | null): number | null {
  if (typeof code === 'number' && Number.isSafeInteger(code)) return code
  if (typeof code === 'string' && /^-?\d+$/.test(code.trim())) return Number(code.trim())
  return null
}

export function authCodeError(code: number | null): DoubaoError | null {
  return code !== null && SIGNED_OUT_CODES.has(code)
    ? new DoubaoError('auth-expired', `豆包不接受当前登录态（错误码 ${code}）`, { serviceCode: code })
    : null
}
