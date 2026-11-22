// ============================================================================
// FootStock Motor — Teto diario absoluto (anti-catraca de noticia, 11-22)
//
// Incidente 2026-11-22: a re-ancora de retomada do CB por noticia (11-16,
// applyCbResumeAnchor) faz closePrice = currentPrice a cada halt causado por
// noticia. Noticias frequentes do mesmo clube empilham: cada uma leva o preco ate
// +-20% da ancora (freio de aproximacao isento, L10 a 20%), o halt re-ancora, a
// proxima soma mais 20%. URU3 saiu de 40 para 258 (+547%) com 23 halts.
//
// Este teto e relativo a openPrice (abertura do dia, resetada so no PRE_OPENING,
// em admin adjust e em auto-recovery) e NAO e movida pela re-ancora de retomada.
// Noticia nao fura o teto. Efeito:
//   - a catraca fica limitada a +-cap por dia (antes: ilimitada);
//   - a re-ancora de retomada continua valendo DENTRO da banda, entao o
//     trava-destrava de 5 em 5 min que o 11-16 corrigiu nao volta;
//   - fora da banda (warm-start, ajuste legado) so movimentos de volta passam:
//     nunca ha salto de preco, so bloqueio do movimento para fora.
//
// Tunavel via MOTOR_DAILY_HARD_CAP (fracao, default 0.20 = mesmo valor do
// threshold de noticia do L10). 0 desliga. Teto operacional 1.0.
// ============================================================================

export const DEFAULT_DAILY_HARD_CAP = 0.2

export function parseDailyHardCap(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return DEFAULT_DAILY_HARD_CAP
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0) return DEFAULT_DAILY_HARD_CAP
  return Math.min(n, 1)
}

export const DAILY_HARD_CAP = parseDailyHardCap(process.env.MOTOR_DAILY_HARD_CAP)

/**
 * Limita `delta` para que o preco resultante nao saia da banda
 * [openPrice*(1-cap), openPrice*(1+cap)]. Movimentos que nao afastam o preco da
 * banda passam intactos. Pura e deterministica.
 *
 * Retorna o delta inalterado quando o teto esta desligado (cap <= 0) ou a
 * referencia e invalida (openPrice <= 0 ou nao-finito).
 */
export function applyDailyHardCap(
  delta: number,
  currentPrice: number,
  openPrice: number,
  cap: number = DAILY_HARD_CAP
): number {
  if (delta === 0 || !(cap > 0)) return delta
  if (!Number.isFinite(openPrice) || openPrice <= 0 || !Number.isFinite(currentPrice)) return delta

  const upper = openPrice * (1 + cap)
  const lower = openPrice * (1 - cap)
  const candidate = currentPrice + delta

  if (delta > 0 && candidate > upper) return Math.max(0, upper - currentPrice)
  if (delta < 0 && candidate < lower) return Math.min(0, lower - currentPrice)
  return delta
}

/**
 * Warm-start: openPrice persistido no DB sobrevive ao restart quando o preco vivo
 * ainda esta dentro da banda do teto diario. Sem isto cada restart re-ancorava a
 * abertura no preco corrente e abria mais `cap` de espaco no mesmo dia.
 *
 * Precedencia: recoveryPrice > persistedOpen (valido e dentro da banda) > currentPrice.
 * Pura e deterministica.
 */
export function resolveWarmStartOpenPrice(
  persistedOpen: number,
  currentPrice: number,
  recoveryPrice: number | null,
  cap: number = DAILY_HARD_CAP
): number {
  if (recoveryPrice !== null) return recoveryPrice
  if (!Number.isFinite(persistedOpen) || persistedOpen <= 0) return currentPrice
  if (!Number.isFinite(currentPrice) || currentPrice <= 0) return persistedOpen
  if (!(cap > 0)) return currentPrice // teto desligado: comportamento legado
  const deviation = Math.abs(currentPrice - persistedOpen) / persistedOpen
  return deviation <= cap ? persistedOpen : currentPrice
}
