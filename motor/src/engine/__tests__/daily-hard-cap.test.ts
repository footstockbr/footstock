/**
 * @jest-environment node
 */
// ============================================================================
// 11-22 — Teto diario absoluto (dailyHardCap.ts) contra a catraca da re-ancora
// de retomada do CB por noticia (applyCbResumeAnchor, 11-16).
//
// Incidente: URU3 40 -> 258 (+547%) com 23 halts; cada noticia levava o preco a
// +20% da ancora, o halt re-ancorava e a noticia seguinte somava mais 20%.
// ============================================================================

import {
  applyDailyHardCap,
  parseDailyHardCap,
  resolveWarmStartOpenPrice,
  DEFAULT_DAILY_HARD_CAP,
} from '../dailyHardCap'
import { PriceCalculator } from '../PriceCalculator'
import { L10_CircuitBreaker } from '../layers/L10_CircuitBreaker'
import { MarketEngine, applyCbResumeAnchor, isNewsDrivenCbHalt } from '../MarketEngine'
import type { AssetState, ClusterParams } from '../../types/motor.types'

const makeState = (over: Partial<AssetState> = {}): AssetState => ({
  id: 'a',
  ticker: 'URU3',
  cluster: 'A_TOP',
  state: 'SP',
  currentPrice: 100,
  openPrice: 100,
  highPrice: 100,
  lowPrice: 100,
  closePrice: 100,
  fairValue: 100,
  volume: 0,
  variance: 0.0001,
  pendingBuyVolume: 0,
  pendingSellVolume: 0,
  isPaused: false,
  haltReason: null,
  haltResumeAt: null,
  newsImpact: 0,
  newsImpactTicks: 0,
  ofiState: 0,
  dailyVolAccum: 0,
  dailySigmaMultiplier: 1.0,
  volatilityMultiplier: 1.0,
  ...over,
})

type CalcPrivate = {
  _applyApproachBrake(d: number, s: AssetState, p?: ClusterParams): number
  _applyDailyHardCap(d: number, s: AssetState, p?: ClusterParams): number
}

describe('applyDailyHardCap', () => {
  test('dentro da banda passa intacto', () => {
    expect(applyDailyHardCap(+1, 110, 100, 0.2)).toBe(1)
    expect(applyDailyHardCap(-1, 90, 100, 0.2)).toBe(-1)
  })

  test('corta o movimento para fora exatamente na borda', () => {
    expect(applyDailyHardCap(+2.5, 119, 100, 0.2)).toBeCloseTo(1, 10)
    expect(applyDailyHardCap(-2.5, 81, 100, 0.2)).toBeCloseTo(-1, 10)
  })

  test('na borda ou fora dela zera o movimento para fora', () => {
    expect(applyDailyHardCap(+1, 120, 100, 0.2)).toBe(0)
    expect(applyDailyHardCap(+1, 150, 100, 0.2)).toBe(0)
    expect(applyDailyHardCap(-1, 50, 100, 0.2)).toBe(0)
  })

  test('fora da banda, movimento de volta passa intacto (sem salto de preco)', () => {
    expect(applyDailyHardCap(-1, 150, 100, 0.2)).toBe(-1)
    expect(applyDailyHardCap(+1, 50, 100, 0.2)).toBe(1)
  })

  test('desligado (cap <= 0) ou referencia invalida: identidade', () => {
    expect(applyDailyHardCap(+5, 150, 100, 0)).toBe(5)
    expect(applyDailyHardCap(+5, 150, 0, 0.2)).toBe(5)
    expect(applyDailyHardCap(+5, 150, Number.NaN, 0.2)).toBe(5)
  })
})

describe('parseDailyHardCap', () => {
  test('default 0.20, valores validos, 0 desliga, teto 1', () => {
    expect(parseDailyHardCap(undefined)).toBe(DEFAULT_DAILY_HARD_CAP)
    expect(parseDailyHardCap('')).toBe(DEFAULT_DAILY_HARD_CAP)
    expect(parseDailyHardCap('abc')).toBe(DEFAULT_DAILY_HARD_CAP)
    expect(parseDailyHardCap('-0.1')).toBe(DEFAULT_DAILY_HARD_CAP)
    expect(parseDailyHardCap('0.15')).toBe(0.15)
    expect(parseDailyHardCap('0')).toBe(0)
    expect(parseDailyHardCap('5')).toBe(1)
  })
})

describe('resolveWarmStartOpenPrice', () => {
  test('recovery vence', () => {
    expect(resolveWarmStartOpenPrice(100, 258, 40, 0.2)).toBe(40)
  })
  test('open persistido dentro da banda sobrevive ao restart', () => {
    expect(resolveWarmStartOpenPrice(100, 93, null, 0.2)).toBe(100)
    expect(resolveWarmStartOpenPrice(100, 120, null, 0.2)).toBe(100)
  })
  test('fora da banda re-ancora no preco atual (sem prender o ativo)', () => {
    expect(resolveWarmStartOpenPrice(100, 130, null, 0.2)).toBe(130)
  })
  test('open persistido invalido cai no preco atual', () => {
    expect(resolveWarmStartOpenPrice(0, 50, null, 0.2)).toBe(50)
    expect(resolveWarmStartOpenPrice(Number.NaN, 50, null, 0.2)).toBe(50)
  })
  test('teto desligado mantem o comportamento legado (preco atual)', () => {
    expect(resolveWarmStartOpenPrice(100, 93, null, 0)).toBe(93)
  })
})

describe('PriceCalculator._applyDailyHardCap', () => {
  const calc = new PriceCalculator(undefined) as unknown as CalcPrivate

  test('noticia ativa NAO isenta o teto (diferente do freio de aproximacao)', () => {
    const s = makeState({ currentPrice: 119.5, newsImpact: 0.8, newsImpactTicks: 20 })
    expect(calc._applyApproachBrake(+2, s)).toBe(2) // freio isento na noticia
    expect(calc._applyDailyHardCap(+2, s)).toBeCloseTo(0.5, 10) // teto corta em 120
  })

  test('re-ancora de retomada nao move o teto (relativo a openPrice, nao closePrice)', () => {
    const s = makeState({ currentPrice: 120, closePrice: 120, openPrice: 100 })
    expect(calc._applyDailyHardCap(+1, s)).toBe(0)
  })

  test('circuitBreakerEnabled=false desliga o teto junto com o CB', () => {
    const s = makeState({ currentPrice: 120 })
    expect(calc._applyDailyHardCap(+1, s, { circuitBreakerEnabled: false } as ClusterParams)).toBe(
      1
    )
  })
})

describe('anti-catraca: noticias seguidas + halt + re-ancora de retomada', () => {
  const calc = new PriceCalculator(undefined) as unknown as CalcPrivate
  const l10 = new L10_CircuitBreaker()

  // Simula N noticias BULLISH seguidas no mesmo dia empurrando +2,5%/tick (SPOT_CAP do
  // L7). A cada halt, a retomada aplica applyCbResumeAnchor como o MarketEngine faz.
  function runNewsBurst(
    withHardCap: boolean,
    newsCount: number
  ): { maxPrice: number; halts: number } {
    const s = makeState()
    let maxPrice = s.currentPrice
    let halts = 0
    for (let n = 0; n < newsCount; n++) {
      s.newsImpact = 0.9
      s.newsImpactTicks = 50
      for (let t = 0; t < 50; t++) {
        let delta = s.currentPrice * 0.025
        delta = calc._applyApproachBrake(delta, s)
        if (withHardCap) delta = calc._applyDailyHardCap(delta, s)
        const candidate = s.currentPrice + delta
        const cb = l10.checkTrigger(candidate, s)
        if (cb.triggered) {
          halts++
          s.cbHaltNewsDriven = isNewsDrivenCbHalt(s)
          // halt de 5 min: pipeline parado; na retomada re-ancora (11-16)
          s.isPaused = false
          applyCbResumeAnchor(s)
          continue
        }
        s.currentPrice = candidate
        maxPrice = Math.max(maxPrice, s.currentPrice)
        s.newsImpactTicks--
      }
      s.newsImpact = 0
      s.newsImpactTicks = 0
    }
    return { maxPrice, halts }
  }

  test('sem o teto a catraca reproduz o incidente (preco dispara)', () => {
    const { maxPrice } = runNewsBurst(false, 6)
    expect(maxPrice).toBeGreaterThan(200)
  })

  test('com o teto o preco nunca passa de openPrice*(1+cap) no dia', () => {
    const { maxPrice } = runNewsBurst(true, 6)
    expect(maxPrice).toBeLessThanOrEqual(100 * (1 + DEFAULT_DAILY_HARD_CAP) + 1e-9)
  })

  test('com o teto nao ha trava-destrava em loop (no maximo um halt por noticia)', () => {
    const { halts } = runNewsBurst(true, 6)
    expect(halts).toBeLessThanOrEqual(6)
  })
})

describe('MarketEngine.adjustPrice reseta openPrice (referencia do teto)', () => {
  test('ajuste admin para o fair value nao fica fora da banda', () => {
    const state = makeState({ currentPrice: 258.7, closePrice: 278, openPrice: 278 })
    const fakeThis = {
      assetStates: new Map([['a', state]]),
      pendingAdminAdjustments: new Map(),
    }
    MarketEngine.prototype.adjustPrice.call(fakeThis, 'a', 40, { reason: 'teste' })
    expect(state.currentPrice).toBe(40)
    expect(state.closePrice).toBe(40)
    expect(state.openPrice).toBe(40)
    // L2 puxando para baixo do novo preco nao e bloqueado pelo teto antigo
    expect(applyDailyHardCap(-0.1, state.currentPrice, state.openPrice)).toBe(-0.1)
  })
})
