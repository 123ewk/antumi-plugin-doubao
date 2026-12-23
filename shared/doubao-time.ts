export const DOUBAO_TIMEZONE = 'Asia/Shanghai'
const SERVICE_DAY = /^\d{4}-\d{2}-\d{2}$/

export function dayIn(timeZone: string, at: number): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at)
}

export function shanghaiDay(at: number = Date.now()): string {
  return dayIn(DOUBAO_TIMEZONE, at)
}

export function isServiceDay(value: unknown): value is string {
  return typeof value === 'string' && SERVICE_DAY.test(value)
}
