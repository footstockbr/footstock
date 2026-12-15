import type { PlanType } from '@/types'

export interface MotorToken {
  token: string
  expiresAt: number
  subject: string
  planType: PlanType
}

export class MarketStreamHttpError extends Error {
  readonly status: number
  readonly retryAfterMs: number

  constructor(response: Response) {
    super('Serviço de cotações indisponível.')
    this.status = response.status
    const retryAfter = response.headers.get('Retry-After')
    const seconds = retryAfter === null ? 0 : Number(retryAfter)
    const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter ?? '') - Date.now()
    this.retryAfterMs = Number.isFinite(delay) ? Math.max(0, delay) : 0
  }
}

export async function fetchMotorToken(signal: AbortSignal): Promise<MotorToken> {
  const response = await fetch('/api/v1/motor/token', {
    credentials: 'same-origin',
    cache: 'no-store',
    signal,
  })
  if (!response.ok) throw new MarketStreamHttpError(response)

  const token = await response.json() as MotorToken
  if (typeof token.token !== 'string' || !token.token || !Number.isSafeInteger(token.expiresAt)
    || typeof token.subject !== 'string' || !token.subject
    || !['JOGADOR', 'CRAQUE', 'LENDA'].includes(token.planType)) {
    throw new Error('Credencial de streaming inválida.')
  }
  return token
}
