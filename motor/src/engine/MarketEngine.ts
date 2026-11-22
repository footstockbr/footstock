// ============================================================================
// FootStock Motor — MarketEngine
// Loop principal de ticks + gestão de estado de ativos + order matching.
// ============================================================================

import type Redis from 'ioredis'
import { PrismaClient } from '@prisma/client'
import { PrismaPg } from '@prisma/adapter-pg'
import { PriceCalculator } from './PriceCalculator'
import { attachSentimentSnapshot, buildPriceAttributionV2, mergePriceAttributions, parsePriceAttribution } from './PriceAttribution'
import { MotorLayerRuntimeConfigService } from './MotorLayerRuntimeConfig'
import { OrderFlowSnapshotService } from './OrderFlowSnapshotService'
import { AttributionPreflightService } from './AttributionPreflightService'
import { OrderBook } from './OrderBook'
import { brtDayKey, sessionManager } from './SessionManager'
import { agentOrchestrator, AssetCluster } from '../agents/AgentOrchestrator'
import type { MarketContext } from '../agents/BaseAgent'
import { getClusterParams } from '../microstructure/clusters'
import { buildMotorTick, buildHaltTick, serializeTick } from '../microstructure/MotorTick'
import { REDIS_CHANNELS } from '../types/events.types'
import type { ActiveNewsImpact, AdminPriceAdjustment, AnyPriceAttribution, AssetState, MotorTick, OrderFlowSnapshot, SessionType, TickInputSnapshot } from '../types/motor.types'
import { logger, motorMetrics } from '../utils/logger'
import { MotorHealthService } from '../services/MotorHealthService'
import { OrderExecutor } from './OrderExecutor'
import { OrderMatcher } from './OrderMatcher'
import { ScheduledOrderRunner } from './ScheduledOrderRunner'
import { MarginCallChecker } from './MarginCallChecker'
import { LeverageInterestRunner } from './LeverageInterestRunner'
import { SentimentWriter } from './SentimentWriter'
import { SentimentCycle } from './SentimentCycle'
import { CLUB_STATE_BY_TICKER } from '../microstructure/clubStates'
import type { PreviousTickDelta } from '../types/motor.types'
import { NUDGE_MIN_PRICE } from './nudge-constants'
import { resolveWarmStartOpenPrice } from './dailyHardCap'
import { deriveAgentQuotes } from './agent-quotes'
import { NEWS_IMPACT_DURATION_TICKS } from '../contracts/news-inject-contract'
// TODO:REMOVE debug instrumentation (loop 06-17-motor-footstock-correcoes-variacoes / T0.1)
import { maybeEmitTickDebug } from '../utils/tickDebug'

// C5 (06-18): default alinhado ao contrato (config/env.ts usa 10000) e a calibracao
// do dt (tick-dt assume tick de 10s). Antes 2000 -> escala de volatilidade 5x errada
// se a env sumisse. Validacao (hardening): rejeita NaN/extremo -> setInterval(NaN) ou
// cadencia agressiva. Floor 1000ms. Em prod MOTOR_TICK_INTERVAL_MS=10000 esta setado.
const TICK_INTERVAL_MS = (() => {
  const n = parseInt(process.env.MOTOR_TICK_INTERVAL_MS ?? '10000', 10)
  return Number.isFinite(n) && n >= 1000 ? n : 10000
})()
// Cadencia da reconciliacao do roster de ativos (ver MarketEngine.syncAssetRoster).
// Ativo criado/reativado/desativado DEPOIS do boot do lider so entra (ou sai) do
// motor por essa reconciliacao — antes dela, `loadAssets()` rodava uma unica vez e
// o roster ficava congelado ate o proximo restart. Default 60s: a janela maxima em
// que uma ordem de um ativo recem-ativado fica sem preco no tick. Floor 5s para nao
// transformar a reconciliacao em carga de banco.
const ROSTER_SYNC_INTERVAL_MS = (() => {
  const n = parseInt(process.env.MOTOR_ROSTER_SYNC_MS ?? '60000', 10)
  return Number.isFinite(n) && n >= 5000 ? n : 60000
})()
// A5 (09-02): chave durada da re-ancora diaria do CB. Guarda o dia-calendario BRT
// (`YYYY-MM-DD`) em que o reset ja rodou, para que N restarts dentro da janela de
// PRE_OPENING resultem em exatamente UMA re-ancora por pregao.
const CB_ANCHOR_DAY_KEY = 'motor:cb_anchor:day'
// 48h: folga de mais de um pregao para o proximo PRE_OPENING reescrever a chave, e
// nenhum residuo eterno se o motor ficar desligado por semanas.
const CB_ANCHOR_DAY_TTL_S = 48 * 60 * 60
const PERSIST_HISTORY_EVERY = 6  // Persistir PriceHistory a cada N ticks ≈ 1min com tick=10s (reduzido de 30 para evitar gráficos degrau-degrau em B_LIQUID/B_ILLIQ; A_TOP persiste sempre — ver item 004)
const PAUSE_RESUME_MS = 5 * 60 * 1000  // 5 minutos absolutos (independente de TICK_INTERVAL_MS)
// Heartbeat a cada N ticks (reduz comandos Redis — TTL do MotorHealthService: 60s)
const HEARTBEAT_EVERY = parseInt(process.env.MOTOR_HEARTBEAT_EVERY ?? '5', 10)
// T1.4 (loop 06-17): semântica de execução de ordens reais. 'pre-agent' (default-safe)
// casa ordens reais no preço PRÉ-agente (somente dinâmica do motor); 'post-agent' casa
// no preço publicado (com o impacto do agente). A decisão pre/pos é uma flag operacional
// (donos: operador técnico + produto/mercado) — trocar de lado não exige reimplementação.
// Qualquer valor diferente de 'post-agent' resolve para o default seguro 'pre-agent'.
const REAL_ORDER_MATCH_PRICE: 'pre-agent' | 'post-agent' =
  process.env.MOTOR_REAL_ORDER_MATCH_PRICE === 'post-agent' ? 'post-agent' : 'pre-agent'
// Threshold de banda do CB usado pelo warm-start (resolveWarmStartClosePrice) para
// decidir re-ancoragem de ativos que reiniciam JA fora da banda (incidente 06-18).
// Casa com o default do L10_CircuitBreaker (8%); respeita override de env.
const WARM_START_CB_THRESHOLD = parseFloat(process.env.MOTOR_CIRCUIT_BREAKER_THRESHOLD ?? '0.08')
// Sanity cap em state.volume — defesa em profundidade contra feedback loop dos
// agents que escalam quantity por volume24h (PanicSeller, MarketMaker).
// MAX_INT64 e ~9.2e18; usar 1e15 (1 quatrilhao) deixa folga absurda para
// volume legitimo e ainda detecta loop bem antes de overflow.
const MAX_DAILY_VOLUME = 1_000_000_000_000_000  // 1e15

/**
 * T2.1 — Soma o volume EXECUTADO de um conjunto de fills casados pelo OrderBook.
 * state.volume reflete fluxo executado (synthetic dos agentes + fills), nunca book
 * pendente; alimentar volume com o book inflava o 24h com ordens que talvez nunca
 * executassem. Pura e determinística (testável com 500 ticks sem fills).
 */
export function sumExecutedVolume(fills: ReadonlyArray<{ quantity: number }>): number {
  let total = 0
  for (const fill of fills) total += fill.quantity
  return total
}

/**
 * T4.2 — Resolve a âncora do circuit breaker (closePrice) no warm-start/hidratação.
 *
 * NÃO re-ancora em currentPrice: re-ancorar a cada reinício do motor descartava a
 * âncora real do dia, alargando a banda de 8% indefinidamente. Combinado com a
 * re-âncora de retomada do CB, produzia a catraca que descia o preço em escada até
 * o floor R$1 (sintoma documentado no próprio loadAssets/tick). A re-âncora legítima
 * acontece apenas na abertura do dia (transição de sessão PRE_OPENING).
 *
 * Precedência:
 *   1. recoveryPrice — auto-recovery reseta o ativo ao preço canônico; a âncora
 *      acompanha esse preço (reset legítimo, não warm-start).
 *   2. persistedClose — a âncora do dia persistida no DB sobrevive ao restart.
 *   3. currentPrice — fallback de segurança quando o close persistido é inválido
 *      (<=0 ou não-finito): evita âncora nula que desligaria o CB (L10 ignora
 *      closePrice === 0). Cobre a condição de reversão "produzir referência nula".
 *
 * Pura e determinística.
 */
export function resolveWarmStartClosePrice(
  persistedClose: number,
  currentPrice: number,
  recoveryPrice: number | null,
  cbThreshold = 0.08,
): number {
  if (recoveryPrice !== null) return recoveryPrice
  if (Number.isFinite(persistedClose) && persistedClose > 0) {
    // Incidente 06-18 (follow-up do T4.2): preservar a ancora persistida quando o preco
    // vivo ja esta FORA da banda do CB (|curr-close|/close >= cbThreshold) causa halt em
    // cadeia permanente no warm-start — a retomada do CB nao re-ancora (T4.2) e o preco
    // nao retorna sozinho na sessao (passo <= 0,35%/tick contra desvio de dezenas de %),
    // ficando preso no trava-destrava de 5 em 5 min. Nesse caso re-ancora ao preco atual
    // (mesma semantica da transicao de sessao), zerando o desvio. Ativos DENTRO da banda
    // mantem a ancora diaria persistida (intencao original do T4.2).
    if (Number.isFinite(currentPrice) && currentPrice > 0) {
      const deviation = Math.abs(currentPrice - persistedClose) / persistedClose
      if (deviation >= cbThreshold) return currentPrice
    }
    return persistedClose
  }
  return currentPrice
}

/**
 * 11-16 — o halt do CB foi causado por noticia? Verdadeiro quando a noticia ainda
 * esta ativa (L10 usa 20%) ou quando o ativo esta na janela de grace pos-noticia
 * (threshold decaindo de 20% para 8%).
 *
 * Por que importa: a retomada NAO re-ancora (T4.2, anti-catraca). Mas um ativo que
 * a noticia levou para [8%, 20%) da ancora e que a reversao nao trouxe de volta
 * dentro da grace fica preso no trava-destrava de 5 em 5 min ate o PRE_OPENING do
 * dia seguinte: durante o halt o pipeline nao roda, entao nem o preco nem a grace
 * andam, e cada retomada re-dispara no tick seguinte (incidente 2026-11-16: PEI3
 * +18,86% apos noticia BULLISH; antes do restart das 18:03, POR3/TIM3/IMO3 tambem).
 *
 * Pura e deterministica.
 */
export function isNewsDrivenCbHalt(
  state: Pick<AssetState, 'newsImpact' | 'newsImpactTicks' | 'newsCbGraceTicks'>,
): boolean {
  const newsActive = state.newsImpact !== 0 && state.newsImpactTicks > 0
  return newsActive || (state.newsCbGraceTicks ?? 0) > 0
}

/**
 * 11-16 — aplica a ancora do CB na retomada de um halt (muta `state`).
 *
 * Halt causado por noticia (`cbHaltNewsDriven`): re-ancora closePrice ao preco
 * corrente. O movimento da noticia e legitimo e passa a valer como referencia. Se a
 * noticia ja expirou (halt na grace), zera a grace: o movimento foi absorvido e a
 * banda volta a ser a normal (8%) a partir da ancora nova. Assim e no maximo UMA
 * re-ancora por noticia, o que nao recria a catraca do T4.2 (halts por ruido).
 * Qualquer outro halt: preserva a ancora do dia (T4.2 intacto).
 *
 * Sempre limpa a marca. Nunca grava ancora nula/invalida (L10 ignora closePrice 0).
 */
export function applyCbResumeAnchor(
  state: Pick<AssetState, 'closePrice' | 'currentPrice' | 'cbHaltNewsDriven' | 'newsImpact' | 'newsImpactTicks' | 'newsCbGraceTicks'>,
): { reanchored: boolean; previousClose: number } {
  const previousClose = state.closePrice
  const newsDriven = state.cbHaltNewsDriven === true
  state.cbHaltNewsDriven = false
  if (!newsDriven || !Number.isFinite(state.currentPrice) || state.currentPrice <= 0) {
    return { reanchored: false, previousClose }
  }
  state.closePrice = state.currentPrice
  const newsActive = state.newsImpact !== 0 && state.newsImpactTicks > 0
  if (!newsActive) state.newsCbGraceTicks = 0
  return { reanchored: true, previousClose }
}

/**
 * C2 (06-18) + A5 (09-02) — decide se a re-ancora diaria do CB (closePrice =
 * currentPrice, reset de openPrice/volume/DailyVolTarget) deve rodar NESTE tick.
 *
 * C2 (06-18): a re-ancora e LEGITIMA apenas no rollover diario, isto e, dentro de
 * PRE_OPENING. Antes (bug) re-ancorava em QUALQUER troca de sessao (PRE_OPENING->
 * TRADING, TRADING->CLOSING_CALL, ...), reabrindo a banda ~4-5x/dia e permitindo
 * drift intradiario maior que o limite diario pretendido.
 *
 * A5 (09-02): a regra era TRANSICAO-SHAPED (`previousSession !== null && previous
 * !== next && next === 'PRE_OPENING'`), entao dependia de o processo ter OBSERVADO
 * a troca ao vivo. Restart do motor dentro dos 15 minutos de PRE_OPENING zerava
 * `previousSessionType`, a condicao caia no primeiro termo e o pregao inteiro
 * rodava SEM reset diario: `openPrice` seguia ancorado no startup antigo e
 * `priceChange24h` acumulava desde entao (o mesmo vetor que fazia Momentum e
 * PanicSeller dispararem permanentemente).
 *
 * A regra agora e DIA-SHAPED: roda uma vez por dia-calendario BRT, na primeira vez
 * que o motor observa PRE_OPENING naquele dia — tenha ele visto a transicao ou nao.
 * `lastAnchorDay` e a chave de idempotencia (durada em Redis, ver
 * MarketEngine.maybeReanchorDailyCbAnchor), o que torna a re-ancora exatamente-uma-
 * vez-por-pregao mesmo com N restarts dentro da janela.
 *
 * RESIDUO DECLARADO: motor que perde a janela inteira de PRE_OPENING (down as 10:45,
 * sobe as 12:00 ja em TRADING) segue sem re-ancora naquele dia. E deliberado —
 * re-ancorar no meio do pregao redefiniria `openPrice` para o preco corrente e
 * destruiria o `priceChange24h` do dia, que e pior que a ausencia do reset.
 *
 * Pura e deterministica.
 */
export function shouldReanchorCbAnchor(
  nextSession: SessionType,
  lastAnchorDay: string | null,
  todayBrtDay: string,
): boolean {
  if (nextSession !== 'PRE_OPENING') return false
  return lastAnchorDay !== todayBrtDay
}

/**
 * T3.1 — Retorno realizado entre o tick anterior e o atual de um ativo:
 *   (currentPrice - previousPrice) / previousPrice
 * Alimenta previousTickDeltas -> L10_Correlation. NÃO usa o close diário: antes
 * o delta saía de (currentPrice - close)/close, que é o retorno DIÁRIO (vs a
 * âncora do CB), inflando a correlação inter-ativos por ordens de grandeza.
 *
 * Sem previousPrice (primeiro tick após (re)start) ou com previousPrice/currentPrice
 * não-positivos o delta é 0 — dado inicial tratável. Crucialmente, NÃO substitui o
 * previousPrice ausente pelo close diário (que produziria um retorno diário espúrio
 * silenciosamente no reinício do motor). Pura e determinística.
 */
export function computeTickReturnDelta(
  currentPrice: number,
  previousPrice: number | undefined,
): number {
  if (previousPrice === undefined || previousPrice <= 0 || currentPrice <= 0) return 0
  return (currentPrice - previousPrice) / previousPrice
}

export class MarketEngine {
  private redis: Redis
  private prisma: PrismaClient
  private calculator: PriceCalculator
  private layerRuntimeConfig: MotorLayerRuntimeConfigService
  /** Últimos resultados de camadas por ativo — exposto via endpoint /layers-debug. */
  private lastLayerResults: Map<string, import('./PriceCalculator').PriceCalculationResult> = new Map()
  private orderBooks: Map<string, OrderBook> = new Map()
  private assetStates: Map<string, AssetState> = new Map()
  private tickTimer: ReturnType<typeof setInterval> | null = null
  private tickCount = 0
  // R1 (06-18): guarda de reentrancia. runTick e async e da await em Redis/DB antes de
  // mutar estado; sem isto, se um tick durar mais que TICK_INTERVAL_MS o setInterval
  // enfileira outro e dois runTick mutam assetStates/previousTickDeltas/tickCount em
  // paralelo (corrupcao temporal). O ciclo sobreposto e PULADO, nao enfileirado.
  private tickInFlight = false
  private tickSkips = 0  // skips consecutivos por reentrancia (observabilidade do R1)
  private healthService: MotorHealthService
  private orderExecutor: OrderExecutor
  private orderMatcher: OrderMatcher
  private orderFlowSnapshotService: OrderFlowSnapshotService
  private scheduledOrderRunner: ScheduledOrderRunner
  private marginCallChecker: MarginCallChecker
  private leverageInterestRunner: LeverageInterestRunner
  private sentimentWriter: SentimentWriter
  /** Deltas percentuais do tick anterior — alimenta L10_Correlation. */
  private previousTickDeltas = new Map<string, PreviousTickDelta>()
  /**
   * Preço de fechamento do TICK anterior por ativo (T3.1) — base do retorno
   * tick-a-tick em previousTickDeltas. Vazio em (re)start: o primeiro tick fica
   * com delta 0 em vez de cair no close diário. NÃO é o close diário do candle.
   */
  private previousTickPrices = new Map<string, number>()
  /** Sessão do tick anterior — detecta transições para resetar âncora do CB. */
  private previousSessionType: SessionType | null = null
  /** Atribuições acumuladas entre candles persistidos por ativo. */
  private pendingAttributions = new Map<string, AnyPriceAttribution[]>()
  /** Ajustes manuais de preço (ADJUST_PRICE) aguardando a próxima atribuição do ativo. */
  private pendingAdminAdjustments = new Map<string, AdminPriceAdjustment[]>()
  /** Timers de retomada do circuit breaker por assetId — cancelados no stop(). */
  private circuitBreakerTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** Wall-clock da ultima reconciliacao de roster (ver syncAssetRoster). */
  private lastRosterSyncMs = 0

  /**
   * Dia-calendario BRT (`YYYY-MM-DD`) da ultima re-ancora diaria do CB aplicada por
   * ESTE processo. Espelho em memoria da chave durada `motor:cb_anchor:day` — guarda
   * o caso em que o Redis aceita o GET mas rejeita o SET: sem ele, uma falha de
   * escrita faria a re-ancora repetir a cada tick da janela de PRE_OPENING, zerando
   * `volume` de novo e de novo. `null` = ainda nao hidratado do Redis neste processo.
   */
  private lastCbAnchorDay: string | null = null

  constructor(redis: Redis) {
    this.redis = redis
    const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL! })
    this.prisma = new PrismaClient({ adapter })
    this.calculator = new PriceCalculator(redis)  // Passa Redis para persistência dos estados de camada
    this.layerRuntimeConfig = new MotorLayerRuntimeConfigService(redis)
    this.healthService = MotorHealthService.getInstance(redis)
    this.orderExecutor = new OrderExecutor(this.prisma, redis)
    this.orderMatcher = new OrderMatcher(this.prisma, redis)
    this.orderFlowSnapshotService = new OrderFlowSnapshotService(this.prisma)
    this.scheduledOrderRunner = new ScheduledOrderRunner(this.prisma, redis, sessionManager)
    this.marginCallChecker = new MarginCallChecker(this.prisma, redis)
    this.leverageInterestRunner = new LeverageInterestRunner(this.prisma, redis)
    this.sentimentWriter = new SentimentWriter({
      prisma: this.prisma,
      assetStates: this.assetStates,
      cycle: new SentimentCycle({ prisma: this.prisma, assetStates: this.assetStates }),
    })
  }

  async start(): Promise<void> {
    const preflight = await this.runAttributionPreflight()
    // Semantica de ATTRIBUTION_STRICT_MODE no boot -- DECIDIDA, nao herdada (09-02).
    // Decisao: preflight vermelho sob modo estrito CONTINUA bloqueando o boot, e a
    // escolha e deliberada. O preflight so checa pre-condicoes de INTEGRIDADE da
    // atribuicao de preco (colunas presentes, schemas Prisma em sincronia, metricas
    // registradas, parser round-trip, escrita+releitura transacional). Se qualquer
    // uma falha, o motor ainda liga, mas grava price_history com atribuicao ausente
    // ou degradada -- e atribuicao errada em serie e pior que motor parado, porque
    // contamina historico que ninguem reconcilia depois. Modo estrito e exatamente
    // o contrato "prefiro nao operar a operar sujo"; enfraquecer isso para warn
    // esvaziaria a flag.
    // Consequencia aceita: um defeito trivial no proprio preflight vira outage sob
    // modo estrito. Foi o risco real de 06-06 a 09-02, quando o canario transacional
    // ficou vermelho por falta de um `::text` (ver AttributionPreflightService.
    // pickSessionType). O que mitiga isso NAO e afrouxar o gate, e sim: (a) so se
    // liga a flag depois de ver `preflight.ok === true` no log de boot; (b) o
    // proprio preflight tem teste de regressao que emula o driver adapter; (c) o
    // rollback e um comando so (ATTRIBUTION_STRICT_MODE=false no servico).
    // Estado desde 09-03: a flag esta LIGADA em producao. Ver
    // blacksmith/value-analysis-causal-rollout.md -- inclusive para o ponto
    // contra-intuitivo de que os dois sites de runtime da flag, em
    // persistPriceHistory, NAO derrubam o motor: descartam o candle em silencio.
    if (!preflight.ok && process.env.ATTRIBUTION_STRICT_MODE === 'true') {
      throw new Error(`[engine] ATTRIBUTION_STRICT_MODE bloqueado: ${preflight.failures.join('; ')}`)
    }
    if (!preflight.ok) {
      logger.warn(`[engine] Preflight de atribuicao degradado: ${preflight.failures.join('; ')}`)
    }
    // Limpa apenas halts de CB expirados (ou sem haltedUntil = dados legados).
    // Halts administrativos (FORCE_CIRCUIT_BREAKER, etc.) são preservados: o operador
    // os criou explicitamente e a intenção é que sobrevivam ao restart.
    // loadAssets() reconcilia o estado em memória a partir do DB.
    const now = new Date()
    const cleared = await this.prisma.asset.updateMany({
      where: {
        isHalted: true,
        haltReason: 'CIRCUIT_BREAKER',
        OR: [
          { haltedUntil: null },          // legado: CB sem timestamp de expiração
          { haltedUntil: { lte: now } },  // CB expirado
        ],
      },
      data: { isHalted: false, haltReason: null, haltedUntil: null },
    })
    if (cleared.count > 0) {
      logger.warn(`[engine] Startup: ${cleared.count} halts de CB expirados/legados limpos do DB`)
    }

    await this.loadAssets()
    logger.info(`[engine] ${this.assetStates.size} ativos carregados. Iniciando ticks...`)

    this.tickTimer = setInterval(() => {
      if (this.tickInFlight) {
        this.tickSkips++
        // Escalona: warn no 1o skip e a cada 6 consecutivos (~1min a 10s). Skips
        // sustentados indicam tick travado em I/O (Redis/DB) — sinal para investigar.
        if (this.tickSkips === 1 || this.tickSkips % 6 === 0) {
          logger.warn(`[engine] tick em andamento — ciclo pulado (anti-reentrancia). skips_consecutivos=${this.tickSkips}`)
        }
        return
      }
      this.tickInFlight = true
      this.runTick()
        .catch(err => logger.error('[engine] Erro no tick:', err))
        .finally(() => { this.tickInFlight = false; this.tickSkips = 0 })
    }, TICK_INTERVAL_MS)
  }

  /**
   * Para o loop de ticks e libera agentes.
   * @param disconnectPrisma Desconectar o Prisma ao final (default: false).
   *   Usar false em failover (engine pode ser reiniciado via start()).
   *   Usar true apenas no shutdown definitivo do processo.
   */
  async stop(disconnectPrisma = false): Promise<void> {
    if (this.tickTimer) {
      clearInterval(this.tickTimer)
      this.tickTimer = null
    }
    for (const timer of this.circuitBreakerTimers.values()) {
      clearTimeout(timer)
    }
    this.circuitBreakerTimers.clear()
    // T3.1 — zera a base de retorno tick-a-tick: após (re)start o primeiro tick
    // recomeça com delta 0, sem herdar o preço de antes do restart nem o close diário.
    this.previousTickPrices.clear()
    this.previousTickDeltas.clear()
    agentOrchestrator.dispose()
    if (disconnectPrisma) {
      await this.prisma.$disconnect()
    }
    logger.info('[engine] Engine encerrado.')
  }

  /**
   * Agenda a retomada de um halt de circuit breaker.
   * Cancela timer anterior do mesmo ativo (idempotente) e registra o novo no Map.
   * Usa sessionManager.getCurrentSession() no momento do disparo — mais correto
   * do que capturar a sessão em runTick() (pode ter mudado após 300s).
   */
  private scheduleCircuitBreakerResume(assetId: string, state: AssetState, delayMs: number): void {
    const existingTimer = this.circuitBreakerTimers.get(assetId)
    if (existingTimer) clearTimeout(existingTimer)

    const cbTimer = setTimeout(() => {
      this.circuitBreakerTimers.delete(assetId)
      state.isPaused = false
      state.haltReason = null
      state.haltResumeAt = null
      // M063-halt — Limpar campos de congelamento de sentimento na retomada
      state.sentimentFrozenAtTick = undefined
      state.sentimentFrozenScore = undefined
      state.sentimentFrozenLabel = undefined
      // T4.2: NÃO re-ancorar closePrice na retomada de halt por ruído. A âncora do
      // dia é preservada da pré-halt. O L9/L10 travam o movimento que excederia a
      // banda, então na retomada currentPrice está logo abaixo de 8% da âncora e o
      // CB não re-dispara. Re-ancorar em currentPrice criava uma catraca: cada halt
      // abria uma banda de 8% nova a partir do preço de retomada, escalando o preço
      // em escada (sintoma documentado: queda em escada até o floor R$1).
      // Exceção 11-16: halt causado por notícia re-ancora (applyCbResumeAnchor),
      // senão o ativo fica no trava-destrava até o PRE_OPENING do dia seguinte.
      const { reanchored, previousClose } = applyCbResumeAnchor(state)
      const sessionType = sessionManager.getCurrentSession()
      logger.info(`[engine] ${state.ticker} retomado após circuit breaker (closePrice=${state.closePrice.toFixed(4)}, currentPrice=${state.currentPrice.toFixed(4)}${reanchored ? `, halt por noticia: ancora ${previousClose.toFixed(4)} -> ${state.closePrice.toFixed(4)}` : ''})`)
      this.persistHaltState(assetId, false, null, null).catch(console.error)
      const resumeTick = buildHaltTick(state, sessionType, null, null)
      resumeTick.isHalted = false
      this.redis.publish(REDIS_CHANNELS.MARKET_TICK, serializeTick([resumeTick])).catch(console.error)
    }, delayMs)

    this.circuitBreakerTimers.set(assetId, cbTimer)
  }

  // ─── fairValues canônicos (Preço IPO) ───────────────────────────────────────
  // Fonte da verdade: Tabela de Precificação IPO 2026 (doc Convocados 2025),
  // espelhada em footstock-next/src/lib/constants/ipo-pricing-2026.ts.
  // Usados como fallback de recuperação quando o DB tem valores corrompidos.
  // MANTER EM SINCRONIA com ipo-pricing-2026.ts ao recalibrar.
  private static readonly CANONICAL_FAIR_VALUES: Record<string, number> = {
    // Série A
    URU3: 40.00, POR3: 36.76, TIM3: 33.60, TRI3: 32.21, GUE3: 28.60,
    GAL3: 26.01, REG3: 23.14, COL3: 22.75, TOR3: 20.29, FUR3: 18.65,
    IMO3: 17.18, PEI3: 16.35, CRZ3: 15.30, RAP3: 13.95, BMP3: 12.22,
    LEA3: 11.28, COX3: 10.45, LEM3: 9.47, CON3: 8.07, RMO3: 8.00,
    // Série B
    LEP3: 12.00, VOZ3: 10.56, LEI3: 8.80, COE3: 8.00, IND3: 8.32,
    CBA3: 11.15, GAP3: 5.78, TIG3: 8.98, PER3: 4.51, DRA3: 7.19,
    LDI3: 7.00, PAN3: 4.79, TIV3: 5.83, TIS3: 5.40, FAS3: 4.33,
    MAC3: 3.75, NAF3: 3.75, ABT3: 3.00, TUB3: 3.22, CAV3: 3.03,
  }

  /**
   * Carga inicial do roster — le todos os ativos ativos e materializa o estado em
   * memoria. Roda UMA vez, no boot do lider. A manutencao continua (ativo criado,
   * reativado ou desativado depois do boot) e de `syncAssetRoster()`.
   */
  private async loadAssets(): Promise<void> {
    const assets = await this.prisma.asset.findMany({ where: { isActive: true } })
    await this.ingestAssets(assets)
    this.lastRosterSyncMs = Date.now()
    logger.info(`[engine] AgentOrchestrator inicializado para ${this.assetStates.size} ativos`)
  }

  /**
   * Reconcilia o roster em memoria com `asset.isActive` do banco.
   *
   * Causa raiz que este metodo fecha: `loadAssets()` so rodava no boot do lider, entao
   * um ativo ativado (ou reativado) depois disso nunca entrava em `assetStates`. Como
   * `runTick()` monta `currentPrices` a partir de `assetStates`, o ticker desse ativo
   * nunca aparecia no mapa e o `OrderExecutor` classificava toda ordem dele como
   * skip — para sempre, ate o cron de expiry. O caminho simetrico tambem existia: um
   * ativo desativado continuava tickando, publicando preco e casando ordem.
   *
   * Roda DENTRO do tick (chamado no topo de `runTick`), nao num setInterval proprio:
   * o guard `tickInFlight` ja serializa o ciclo, entao mutar `assetStates` aqui nao
   * corre contra os `for..of` do proprio tick. Um timer paralelo criaria exatamente
   * essa corrida.
   *
   * Custo em regime: uma query so de ids. Nao ha indice em `is_active`, entao isso e um
   * seq scan — barato pelo tamanho da tabela (dezenas de linhas), nao por indice. A
   * leitura completa da linha so acontece quando ha ativo novo.
   *
   * Publico por ser tambem a costura de teste e o gancho para um futuro disparo
   * reativo (admin action / canal Redis) — hoje o unico chamador e o tick.
   */
  async syncAssetRoster(): Promise<{ added: string[]; removed: string[] }> {
    const active = await this.prisma.asset.findMany({
      where: { isActive: true },
      select: { id: true },
    })
    const activeIds = new Set(active.map(a => a.id))

    const added = [...activeIds].filter(id => !this.assetStates.has(id))
    const removed = [...this.assetStates.keys()].filter(id => !activeIds.has(id))
    if (added.length === 0 && removed.length === 0) return { added, removed }

    for (const assetId of removed) this.forgetAsset(assetId)

    if (added.length > 0) {
      const rows = await this.prisma.asset.findMany({ where: { id: { in: added } } })
      await this.ingestAssets(rows)
    }

    logger.warn(
      `[engine] roster reconciliado: +${added.length} ativo(s), -${removed.length} ativo(s) ` +
      `— total ${this.assetStates.size}`
    )
    return { added, removed }
  }

  /**
   * Remove um ativo do estado em memoria. Simetrico ao que `ingestAssets` cria:
   * estado, book, timer de CB, series temporais por assetId, ultimo resultado de
   * camada (chaveado por ticker) e os agentes do orchestrator. Sem isso, desativar
   * um ativo vazava memoria e o ativo seguia tickando.
   *
   * Atribuicoes ainda nao persistidas do ativo sao descartadas — a persistencia so
   * acontece no candle, e o ativo saiu do roster antes de fechar. Perda de dado de
   * auditoria, entao vai em log com a contagem em vez de sumir em silencio.
   */
  /**
   * A5 (09-02) — aplica a re-ancora diaria do CB no maximo UMA vez por dia-calendario
   * BRT, na primeira vez que o motor observa PRE_OPENING naquele dia.
   *
   * Idempotencia em duas camadas, ambas necessarias:
   *   - `motor:cb_anchor:day` no Redis: sobrevive a restart, que e exatamente o caso
   *     que o bug A5 deixava passar (motor reinicia dentro dos 15min de PRE_OPENING,
   *     `previousSessionType` volta a null e o dia inteiro roda sem reset).
   *   - `this.lastCbAnchorDay` em memoria: sobrevive a Redis indisponivel. Sem ele,
   *     um SET que falha faria a re-ancora repetir a cada tick da janela.
   *
   * TTL de 48h na chave: folga de mais de um pregao para o proximo PRE_OPENING
   * reescrever, e nenhum lixo eterno se o motor for desligado por semanas.
   *
   * Nunca lanca: falha de Redis DEGRADA a durabilidade (volta a valer so a memoria do
   * processo) mas nao pode derrubar o tick.
   */
  private async maybeReanchorDailyCbAnchor(sessionType: SessionType, at: Date): Promise<void> {
    if (sessionType !== 'PRE_OPENING') return

    const today = brtDayKey(at)

    // Hidratacao preguicosa: so custa um GET no primeiro PRE_OPENING apos o boot.
    if (this.lastCbAnchorDay === null) {
      try {
        this.lastCbAnchorDay = await this.redis.get(CB_ANCHOR_DAY_KEY)
      } catch (err) {
        logger.warn(`[engine] leitura de ${CB_ANCHOR_DAY_KEY} falhou — re-ancora diaria cai para memoria do processo: ${String(err)}`)
      }
    }

    if (!shouldReanchorCbAnchor(sessionType, this.lastCbAnchorDay, today)) return

    for (const s of this.assetStates.values()) {
      s.closePrice = s.currentPrice  // âncora diária do CB = preço de abertura do dia
      this.calculator.resetDailyVolTarget(s)
      s.volume = 0  // Reset volume 24h (evita acumulação ilimitada de volume sintético)
      // BUG FIX: openPrice nunca era resetado, fazendo priceChange24h acumular
      // negativamente desde o startup do motor. Depois de algumas horas, o
      // MomentumAgent (vende quando change < -2%) e o PanicSellerAgent (vende
      // quando change < -10%) disparavam permanentemente, sobrepondo o pull do
      // L2_FundamentalAnchor (+0.3%/tick) com pressão vendedora de -2%/tick.
      // Combinado com o ciclo de circuit breaker (re-âncora closePrice para baixo
      // a cada 5 min), os preços desciam em escada até bater no floor R$1.
      // Reseta openPrice junto com closePrice a cada sessão PRE_OPENING, tornando
      // priceChange24h relativo à abertura do dia corrente — não ao startup.
      s.openPrice = s.currentPrice
    }
    this.calculator.resetDailyVolCap()  // compatibilidade retroativa

    // Marca ANTES de persistir: o espelho em memoria e o que impede a repeticao no
    // proximo tick caso o SET abaixo falhe.
    this.lastCbAnchorDay = today
    try {
      await this.redis.set(CB_ANCHOR_DAY_KEY, today, 'EX', CB_ANCHOR_DAY_TTL_S)
    } catch (err) {
      logger.warn(`[engine] escrita de ${CB_ANCHOR_DAY_KEY} falhou — re-ancora do dia ${today} nao sobrevive a restart: ${String(err)}`)
    }

    logger.info(
      `[engine] CB anchor (closePrice), DailyVolTarget, volume e openPrice resetados para novo dia (PRE_OPENING) — dia BRT ${today}, ${this.assetStates.size} ativos`
    )
  }

  private forgetAsset(assetId: string): void {
    const state = this.assetStates.get(assetId)
    const timer = this.circuitBreakerTimers.get(assetId)
    if (timer) {
      clearTimeout(timer)
      this.circuitBreakerTimers.delete(assetId)
    }
    const droppedAttributions = this.pendingAttributions.get(assetId)?.length ?? 0
    this.assetStates.delete(assetId)
    this.orderBooks.delete(assetId)
    this.previousTickDeltas.delete(assetId)
    this.previousTickPrices.delete(assetId)
    this.pendingAttributions.delete(assetId)
    this.pendingAdminAdjustments.delete(assetId)
    if (state) this.lastLayerResults.delete(state.ticker)
    agentOrchestrator.removeAsset(assetId)
    logger.warn(
      `[engine] ativo removido do roster (isActive=false): ${state?.ticker ?? assetId}` +
      (droppedAttributions > 0 ? ` — ${droppedAttributions} atribuicao(oes) pendente(s) descartada(s)` : '')
    )
  }

  /**
   * Materializa `AssetState` (+ book, agentes, timer de CB, hidratacao do Redis) para
   * um lote de linhas de `asset`. Caminho UNICO de construcao de estado: usado tanto
   * pela carga do boot quanto pela reconciliacao de roster. Duplicar este bloco faria
   * auto-recovery, warm-start e reconciliacao de halt divergirem entre os dois.
   */
  private async ingestAssets(assets: Awaited<ReturnType<PrismaClient['asset']['findMany']>>): Promise<void> {
    if (assets.length === 0) return
    const loadTime = Date.now()
    /** Estados criados NESTE lote — so eles sao hidratados do Redis no final. */
    const ingested: AssetState[] = []

    // C1 (06-18): o warm-start re-ancora ativos fora da banda do CB usando o MESMO
    // threshold por cluster que o L10 usa no tick (runtime config do Redis ->
    // halt_trigger por cluster), e nao a constante de env solta. Sem isso, se o
    // operador setar motor:layers:config:v1 com halt_trigger != env, o warm-start
    // decidiria re-ancora com uma banda e o CB haltaria com outra (pode nao destravar).
    const runtimeConfig = await this.layerRuntimeConfig.getConfig()

    // Assets que precisam de update no DB (fairValue corrompido ou preço no floor)
    const recoveryUpdates: Array<{ id: string; ticker: string; price: number; fv: number }> = []

    for (const asset of assets) {
      // Warm start: a âncora do CB (closePrice) adota o close persistido do dia
      // (ver resolveWarmStartClosePrice abaixo), preservando a banda real entre
      // reinícios. L9/L10 comparam currentPrice vs closePrice.
      const rawPrice = Number(asset.currentPrice)

      // ── Auto-recovery ────────────────────────────────────────────────────
      // Se o DB tem fairValue corrompido (ex: antigo reset-prices setou valor
      // errado) ou preço no floor (R$1), usa o valor canônico do seed.
      // Condições de recovery:
      //   A) fairValue no DB < 50% do canônico (corrompido pelo reset-prices bugado)
      //   B) currentPrice <= 1.5 (no floor) e canônico existe
      //   C) currentPrice > canônico * 4 (inflado por CB loop ascendente) — DESTRUTIVO,
      //      default log-only (ver C4 abaixo)
      const canonicalFV = MarketEngine.CANONICAL_FAIR_VALUES[asset.ticker]
      const dbFairValue  = Number(asset.fairValue ?? 0)
      const dbPrice      = rawPrice

      let recoveryPrice: number | null = null
      if (canonicalFV) {
        const fvCorrupted  = dbFairValue > 0 && dbFairValue < canonicalFV * 0.5
        const atFloor      = dbPrice <= NUDGE_MIN_PRICE * 1.5
        const inflated     = dbPrice > canonicalFV * 4
        // C4 (06-18): o trigger `inflated` reseta um ativo possivelmente LEGITIMO
        // (valorizacao real > 4x) para o IPO no boot, de forma destrutiva e silenciosa,
        // sem dono. Default agora e LOG-ONLY: so reseta com MOTOR_AUTORECOVERY_INFLATED=true
        // (acao explicita de operador). fvCorrupted/atFloor (corrupcao clara) seguem ativos.
        const inflatedActionable = inflated && process.env.MOTOR_AUTORECOVERY_INFLATED === 'true'
        if (inflated && !inflatedActionable) {
          logger.warn(
            `[engine] AUTO-RECOVERY inflated DETECTADO (log-only, NAO resetado): ${asset.ticker} ` +
            `price ${dbPrice.toFixed(2)} > 4x canonico ${canonicalFV}. ` +
            `Setar MOTOR_AUTORECOVERY_INFLATED=true para resetar (decisao de operador).`
          )
          // Metrica: preco inflado nao deve passar despercebido so por estar em log.
          this.redis.incr('motor:metrics:inflated_detected').catch(() => {})
        }
        if (fvCorrupted || atFloor || inflatedActionable) {
          recoveryPrice = canonicalFV
          logger.warn(
            `[engine] AUTO-RECOVERY ${asset.ticker}: price ${dbPrice.toFixed(2)}→${canonicalFV} ` +
            `fv ${dbFairValue.toFixed(2)}→${canonicalFV} ` +
            `(fvCorrupted=${fvCorrupted} atFloor=${atFloor} inflated=${inflatedActionable})`
          )
          recoveryUpdates.push({ id: asset.id, ticker: asset.ticker, price: canonicalFV, fv: canonicalFV })
        }
      }

      const currentPriceNum = recoveryPrice ?? rawPrice

      // Reconciliar halt: CB com haltedUntil futuro reatualiza memória e agenda timer;
      // halt admin (sem haltedUntil) persiste como isPaused=true sem retomada automática.
      const haltedUntilMs = asset.haltedUntil?.getTime() ?? null
      const isCbHaltActive =
        asset.isHalted &&
        asset.haltReason === 'CIRCUIT_BREAKER' &&
        haltedUntilMs !== null &&
        haltedUntilMs > loadTime
      const isAdminHalt = asset.isHalted && asset.haltReason !== 'CIRCUIT_BREAKER'
      // Assets em recovery são sempre deshalted — o halt foi causado pelo bug
      const isPaused = recoveryPrice === null && (isCbHaltActive || isAdminHalt)

      const state: AssetState = {
        id: asset.id,
        ticker: asset.ticker,
        cluster: asset.cluster as AssetState['cluster'],
        state: CLUB_STATE_BY_TICKER[asset.ticker] ?? '',
        currentPrice: currentPriceNum,
        // 11-22: a abertura do dia sobrevive ao restart quando o preco vivo ainda esta
        // dentro da banda do teto diario (dailyHardCap.ts). Re-ancorar em currentPrice
        // a cada restart abria mais `cap` de espaco no mesmo dia (mesma classe do T4.2).
        openPrice: resolveWarmStartOpenPrice(Number(asset.openPrice), currentPriceNum, recoveryPrice),
        highPrice: currentPriceNum,
        lowPrice: currentPriceNum,
        // T4.2: warm start NÃO re-ancora a âncora do CB em currentPrice — adota o
        // close persistido do dia (resolveWarmStartClosePrice). Re-ancorar a cada
        // restart alargava a banda de 8% e alimentava a escada de preço.
        // C1: o threshold de re-ancora fora-da-banda vem do runtime config por cluster
        // (mesma fonte do L10), com fallback ao default de cluster e ao env.
        closePrice: resolveWarmStartClosePrice(
          Number(asset.closePrice),
          currentPriceNum,
          recoveryPrice,
          (runtimeConfig.clusterParams[asset.cluster as AssetState['cluster']]
            ?? getClusterParams(asset.cluster as AssetState['cluster'])).circuitBreakerThreshold
            ?? WARM_START_CB_THRESHOLD,
        ),
        fairValue: recoveryPrice ?? Number(asset.fairValue ?? asset.currentPrice),
        volume: 0,
        variance: 0.00001,  // Variância GARCH inicial (reduzida 10x: evita ruído GARCH soterrar L2_Anchor)
        pendingBuyVolume: 0,
        pendingSellVolume: 0,
        isPaused,
        haltReason: isPaused ? (asset.haltReason ?? null) : null,
        haltResumeAt: isCbHaltActive ? haltedUntilMs : null,
        newsImpact: 0,
        newsImpactTicks: 0,
        activeNewsImpacts: [],
        ofiState: 0,               // L4_OFI: OFI_t inicial (sem acumulação)
        dailyVolAccum: 0,          // L9_DailyVolTarget: acumulador diário de variação
        dailySigmaMultiplier: 1.0, // L9_DailyVolTarget: multiplicador sigma (1.0 = normal)
        volatilityMultiplier: 1.0, // SessionManager: multiplicador por sessão (setado a cada tick)
        // M063 — Hidratação de sentimento do DB: rótulo e score sobrevivem a restart.
        // sentimentLastFlipTick inicia em 0 — o tick exato do flip não é persistido,
        // mas o rótulo/score restaurados mantêm a histerese até o próximo tick de cálculo.
        // (bracket notation: campos adicionados ao schema pela migration 002; o type
        // do Prisma client do motor será sincronizado no próximo install.)
        sentimentScore: (asset as Record<string, unknown>).sentimentScore != null
          ? Number((asset as Record<string, unknown>).sentimentScore) : 0,
        sentimentLabel: asset.sentiment ?? 'NEUTRAL',
        sentimentReason: ((asset as Record<string, unknown>).sentimentReason as string | null) ?? null,
        sentimentComponents: ((asset as Record<string, unknown>).sentimentComponents as Record<string, unknown> | null) ?? null,
        sentimentLastFlipTick: 0,
      }

      this.assetStates.set(asset.id, state)
      this.orderBooks.set(asset.id, new OrderBook())
      ingested.push(state)

      // CB ainda ativo: reagendar retomada pelo tempo restante
      if (isCbHaltActive && haltedUntilMs) {
        const remainingMs = Math.max(0, haltedUntilMs - Date.now())
        this.scheduleCircuitBreakerResume(asset.id, state, remainingMs)
        logger.warn(`[engine] ${asset.ticker} halt CB ativo — retomada reagendada em ${Math.ceil(remainingMs / 1000)}s`)
      }

      // Inicializar agentes para este ativo conforme seu cluster real
      const clusterMap: Record<string, AssetCluster> = {
        A_TOP: AssetCluster.A_TOP,
        A_MID: AssetCluster.A_MID,
        A_SMALL: AssetCluster.A_SMALL,
        B_LIQUID: AssetCluster.B_LIQUID,
        B_ILLIQ: AssetCluster.B_ILLIQ,
      }
      const cluster = clusterMap[state.cluster] ?? AssetCluster.B_ILLIQ
      agentOrchestrator.initAsset(asset.id, cluster)
    }

    // Persistir recoveries no DB (fire-and-forget com log de erros)
    if (recoveryUpdates.length > 0) {
      logger.warn(`[engine] Persistindo ${recoveryUpdates.length} auto-recoveries no DB...`)
      Promise.allSettled(
        recoveryUpdates.map(r =>
          this.prisma.asset.update({
            where: { id: r.id },
            data: {
              currentPrice: r.price,
              openPrice:    r.price,
              closePrice:   r.price,
              fairValue:    r.fv,
              isHalted:     false,
              haltReason:   null,
              haltedUntil:  null,
            },
          }).then(() => logger.info(`[engine] Recovery DB ok: ${r.ticker} → ${r.price}`))
           .catch((err: unknown) => logger.error(`[engine] Recovery DB fail: ${r.ticker}`, err))
        )
      )
    }

    // Hydratar estados críticos do Redis (variance GARCH, OFI state, daily vol)
    // Executado após todos os ativos terem sido carregados com defaults seguros.
    // APENAS os estados deste lote: numa reconciliacao de roster em pleno tick,
    // re-hidratar o roster inteiro sobrescreveria variance/OFI vivos em memoria pelo
    // ultimo snapshot persistido no Redis — teria o efeito de um restart parcial.
    const hydratePromises = ingested.map(state => this.calculator.hydrateFromRedis(state))
    await Promise.allSettled(hydratePromises)
  }

  private async runAttributionPreflight(): Promise<{ ok: boolean; failures: string[] }> {
    const preflight = await new AttributionPreflightService(this.prisma).run()
    for (const detail of preflight.details) {
      if (detail.code === 'ATTRIBUTION_SCHEMA_DRIFT') {
        logger.warn(`[engine] hipotese: drift de schema Prisma detectado antes do modo estrito: ${detail.message}`)
      } else if (detail.code === 'ATTRIBUTION_SCHEMA_SYNC_SKIPPED') {
        // F2 (06-18): Zero Silencio — registra que o cross-schema sync foi PULADO (esperado
        // no container motor-only); operador sabe que a deteccao de drift fica para o CI.
        logger.info(`[engine] attribution schema-sync pulado (nao bloqueia o boot): ${detail.message}`)
      }
    }
    return { ok: preflight.ok, failures: preflight.failures }
  }

  private async runTick(): Promise<void> {
    const tickStartedAt = new Date()
    const tickStartedMs = Date.now()
    this.tickCount++

    // Roster: ativo criado/reativado/desativado depois do boot entra (ou sai) por aqui.
    // Falha de reconciliacao NAO derruba o tick — o ciclo segue com o roster anterior,
    // que e exatamente o comportamento de antes desta correcao.
    if (tickStartedMs - this.lastRosterSyncMs >= ROSTER_SYNC_INTERVAL_MS) {
      this.lastRosterSyncMs = tickStartedMs
      try {
        await this.syncAssetRoster()
      } catch (err) {
        logger.error('[engine] reconciliacao de roster falhou — tick segue com o roster anterior:', err)
      }
    }
    const sessionType = sessionManager.getCurrentSession()
    const runtimeConfig = await this.layerRuntimeConfig.getConfig()
    const volatilityMultiplier =
      runtimeConfig.sessionMultipliers[sessionType] ?? sessionManager.getVolatilityMultiplier(sessionType)
    const layersEnabled = runtimeConfig.clusterParams.A_TOP.layersEnabled
    if (layersEnabled) this.sentimentWriter.updateLayersEnabled(layersEnabled)
    const ticks: MotorTick[] = []
    const orderFlowSnapshots = await this.orderFlowSnapshotService.capture([...this.assetStates.keys()], tickStartedAt)

    // Transição de sessão (apenas log — a re-âncora diária NÃO depende dela; ver A5).
    if (this.previousSessionType !== null && this.previousSessionType !== sessionType) {
      logger.info(`[engine] Transição de sessão: ${this.previousSessionType} → ${sessionType}`)
    }
    this.previousSessionType = sessionType

    // A5 (09-02): a re-âncora diária roda FORA do `if` de transição. Amarrada à
    // transição observada ao vivo, um restart dentro dos 15min de PRE_OPENING pulava
    // o reset do dia inteiro (ver shouldReanchorCbAnchor).
    await this.maybeReanchorDailyCbAnchor(sessionType, tickStartedAt)

    // Incluir ticks de halt para ativos suspensos (frontend precisa saber do halt em tempo real)
    for (const [, state] of this.assetStates) {
      if (!state.isPaused) continue
      // M063-halt — Congelar sentimento na primeira iteracao de halt (idempotente)
      if (state.sentimentFrozenAtTick === undefined) {
        state.sentimentFrozenAtTick = this.tickCount
        state.sentimentFrozenScore = state.sentimentScore ?? 0
        state.sentimentFrozenLabel = state.sentimentLabel ?? 'NEUTRAL'
      }
      // Usa haltReason e haltResumeAt persistidos no estado (evita hardcode e preserva estimativa)
      ticks.push(buildHaltTick(state, sessionType, state.haltReason ?? 'CIRCUIT_BREAKER', state.haltResumeAt))
    }

    for (const [assetId, state] of this.assetStates) {
      if (state.isPaused) continue

      try {
        const params = runtimeConfig.clusterParams[state.cluster] ?? getClusterParams(state.cluster)
        const orderBook = this.orderBooks.get(assetId)!
        const previousPrice = state.currentPrice
        const tickId = `${assetId}:${this.tickCount}:${tickStartedAt.getTime()}`
        const orderFlowSnapshot = orderFlowSnapshots.get(assetId)

        // Atualizar volumes pendentes no estado
        state.pendingBuyVolume = orderFlowSnapshot
          ? orderFlowSnapshot.openBuyQty + orderFlowSnapshot.marketBuyQty
          : orderBook.getBuyVolume()
        state.pendingSellVolume = orderFlowSnapshot
          ? orderFlowSnapshot.openSellQty + orderFlowSnapshot.marketSellQty
          : orderBook.getSellVolume()

        // Gerar ruído gaussiano (Box-Muller)
        const noise = this.gaussianNoise()

        // Propagar multiplicador de sessão para o estado (L1/L3 leem de state)
        state.volatilityMultiplier = volatilityMultiplier

        // T1.4: os agentes são computados ANTES do PriceCalculator e o impacto entra
        // como delta DENTRO do pipeline (antes de L8/correlação/freio/L10). O contexto
        // do agente usa o preço de início do tick (previousPrice = state.currentPrice),
        // não o preço pós-camadas — o agente reage ao mercado estabelecido e seu impacto
        // flui pelo motor, em vez de ser aplicado por fora escapando do cap e do CB.
        //
        // Spread bid-ask do BOOK REAL na unidade FRACIONAL (ask-bid)/mid — a mesma
        // de TARGET_SPREAD do MarketMaker. Fallback: params.spread (spread base do
        // cluster, já fracional) quando o book está vazio/unilateral. ANTES (Item
        // T1.1 do loop 06-17): ctx.spread era newPrice*0.002, um valor ABSOLUTO
        // comparado contra TARGET_SPREAD=0.001 (fração) — o mismatch de unidade
        // fazia o MarketMaker disparar em todo tick. A fórmula de impacto NÃO muda.
        // Logica pura e testada em isolamento: ver agent-quotes.ts + __tests__.
        const { bid: agentBid, ask: agentAsk, spread: fractionalSpread } = deriveAgentQuotes(
          orderBook.getBestBid(),
          orderBook.getBestAsk(),
          previousPrice,
          params.spread,
        )

        // Aplicar impacto dos agentes de mercado (module-8/TASK-3)
        const agentCtx: MarketContext = {
          ticker: state.ticker,
          currentPrice: previousPrice,
          fairValue: state.fairValue, // Fair value da coluna fair_value (âncora OU)
          priceChange24h: state.openPrice > 0 ? (previousPrice - state.openPrice) / state.openPrice : 0,
          volume24h: state.volume,
          baseVolume: params.baseVolume, // T2.2: profundidade fixa do cluster (desacopla quantity de state.volume)
          bid: agentBid,
          ask: agentAsk,
          spread: fractionalSpread,
          session: sessionType,
          volatilityMultiplier,
        }
        const { impact: agentImpact, syntheticVolume, marketMakerDecision } = agentOrchestrator.tickAsset(assetId, agentCtx)

        // Calcular novo preço via 10 camadas (L1-L10) + Correlação, com o impacto do
        // agente injetado como delta antes de L8/correlação/freio/L10 (T1.4).
        const calcResult = this.calculator.calculate(state, params, noise, this.previousTickDeltas, agentImpact)
        const { newPrice, enginePrice, halted } = calcResult

        // Armazenar resultado das camadas para o endpoint de debug (admin only)
        this.lastLayerResults.set(state.ticker, calcResult)

        if (halted) {
          // Circuit breaker: notificar, pausar e persistir halt no DB. O agente já foi
          // ticado neste ciclo (seu impacto pode ter contribuído para o halt — é o
          // comportamento desejado: agente sujeito ao CB); o volume sintético NÃO é
          // acumulado em tick de halt.
          const variationPct = state.closePrice > 0
            ? Math.abs((state.currentPrice - state.closePrice) / state.closePrice) * 100
            : 0
          const haltDurationMs = runtimeConfig.haltDurationMs || PAUSE_RESUME_MS
          const resumeAt = Date.now() + haltDurationMs
          state.isPaused = true
          state.haltReason = 'CIRCUIT_BREAKER'
          state.haltResumeAt = resumeAt
          state.cbHaltNewsDriven = isNewsDrivenCbHalt(state)
          this.notifyCircuitBreaker(
            assetId,
            state.ticker,
            variationPct,
            resumeAt,
            sessionType,
            Math.round(haltDurationMs / 1000),
          ).catch(console.error)
          this.scheduleCircuitBreakerResume(assetId, state, haltDurationMs)
          continue
        }

        // Preço publicado (canônico): inclui o impacto do agente, já capado por L8 e
        // verificado pelo CB dentro do calculate. NÃO há mais o caminho alternativo
        // finalPrice = newPrice*(1+agentImpact) — o floor já foi reaplicado no calculate.
        const finalPrice = newPrice

        // T1.4 default-safe: ordens reais casam ao preço PRÉ-agente por padrão
        // (MOTOR_REAL_ORDER_MATCH_PRICE=pre-agent). O toggle 'post-agent' casa no preço
        // publicado (com agente). A decisão pre/pos é uma flag operacional, não
        // reimplementação. Ver env.ts e .env.example.
        const matchPrice = REAL_ORDER_MATCH_PRICE === 'post-agent' ? finalPrice : enginePrice
        const tickEndedAt = new Date()
        // Ajustes admin aplicados desde a última atribuição deste ativo: o salto
        // old→new ocorreu entre ticks, então a atribuição parte do preço
        // PRÉ-ajuste para que o delta explicado bata com o candle observado.
        const adminAdjustments = this.pendingAdminAdjustments.get(assetId)
        if (adminAdjustments) this.pendingAdminAdjustments.delete(assetId)
        const attributionPreviousPrice = adminAdjustments?.[0]?.previousPrice ?? previousPrice
        const inputSnapshot: TickInputSnapshot = Object.freeze({
          tickId,
          assetId,
          ticker: state.ticker,
          startedAt: tickStartedAt.toISOString(),
          previousPrice,
          pendingBuyVolume: state.pendingBuyVolume,
          pendingSellVolume: state.pendingSellVolume,
          orderFlowSnapshot,
          activeNewsImpacts: (state.activeNewsImpacts ?? []).map((news) => ({ ...news })),
          sessionType,
        })
        const attribution = buildPriceAttributionV2({
          previousPrice: attributionPreviousPrice,
          // enginePrice = preço PRÉ-agente (T1.4); a atribuição deriva o delta do agente
          // como finalPrice - enginePrice. Antes era newPrice (que já incluía o agente
          // por fora), o que zerava a contribuição atribuída ao agente.
          enginePrice,
          finalPrice,
          agentImpact,
          syntheticVolume,
          pendingBuyVolume: state.pendingBuyVolume,
          pendingSellVolume: state.pendingSellVolume,
          sessionType,
          layerResults: calcResult.layerResults,
          generatedAt: tickEndedAt,
          tickId,
          tickStartedAt,
          tickEndedAt,
          tickCount: 1,
          inputSnapshot,
          orderFlowSnapshot,
          activeNewsImpacts: inputSnapshot.activeNewsImpacts,
          adminAdjustments,
        })
        motorMetrics.observe('price_attribution_payload_bytes', attribution.payloadBytes)
        const pendingAttributions = this.pendingAttributions.get(assetId) ?? []
        pendingAttributions.push(attribution)
        this.pendingAttributions.set(assetId, pendingAttributions)

        // Acumular volume sintético dos agentes (sem isso, volume 24h fica zero).
        // Clamp em MAX_DAILY_VOLUME garante que mesmo se um agente novo escapar
        // do cap interno, nao ha overflow do BigInt persistido em assets.volume.
        state.volume = Math.min(state.volume + syntheticVolume, MAX_DAILY_VOLUME)

        // Match de ordens pendentes ao preço de execução escolhido pelo toggle T1.4
        // (default pre-agente: matchPrice == enginePrice; post-agente: == finalPrice).
        const fills = orderBook.matchOrders(matchPrice)
        const executedVolume = sumExecutedVolume(fills)
        if (fills.length > 0) {
          this.processFills(fills, state).catch(console.error)
        }

        // Atualizar estado em memória
        state.currentPrice = finalPrice
        state.highPrice = Math.max(state.highPrice, finalPrice)
        state.lowPrice = Math.min(state.lowPrice, finalPrice)
        // T2.1 — volume 24h acumula APENAS fluxo EXECUTADO (fills casados neste tick).
        // O book pendente é "book pressure", métrica SEPARADA exposta em state.bookPressure;
        // somá-lo a state.volume inflava o 24h com ordens que talvez nunca executem.
        // IMPORTANTE: pendingBuy/SellVolume são NEAR-TOUCH (filtrados por proximidade) — corretos
        // para L4 (OFI) e L5 (KyleLambda), que são IMPACTO DE FLUXO e não devem contar liquidez
        // passiva longe do mercado. Mas o bookPressure é PROFUNDIDADE do book e deve refletir TODO
        // o repouso: usa os totais não-filtrados do snapshot (fallback ao pending quando ausente).
        state.bookPressure = orderFlowSnapshot
          ? orderFlowSnapshot.totalOpenBuyQty + orderFlowSnapshot.totalOpenSellQty
            + orderFlowSnapshot.marketBuyQty + orderFlowSnapshot.marketSellQty
          : state.pendingBuyVolume + state.pendingSellVolume
        state.volume = Math.min(state.volume + executedVolume, MAX_DAILY_VOLUME)

        const tick = buildMotorTick(state, finalPrice, sessionType)
        ticks.push(tick)

        // TODO:REMOVE debug instrumentation (loop 06-17-motor-footstock-correcoes-variacoes / T0.1)
        // No-op quando MOTOR_TICK_DEBUG está OFF. Apenas LÊ campos já computados.
        maybeEmitTickDebug({
          timestamp: tick.timestamp,
          ticker: state.ticker,
          agentImpact,
          syntheticVolume,
          stateVolume: state.volume,
          pendingBuyVolume: state.pendingBuyVolume,
          pendingSellVolume: state.pendingSellVolume,
          marketMakerDecision,
          ofiState: state.ofiState ?? 0,
          layerResults: calcResult.layerResults,
        })

        /** A_TOP persiste sempre (FDD canônico). Demais tiers persistem a cada PERSIST_HISTORY_EVERY ticks. */
        const shouldPersist =
          state.cluster === 'A_TOP' ||
          this.tickCount % PERSIST_HISTORY_EVERY === 0

        if (shouldPersist) {
          const persistedAttribution = mergePriceAttributions(
            this.pendingAttributions.get(assetId) ?? [attribution],
            new Date(tick.timestamp),
          )
          this.pendingAttributions.delete(assetId)
          this.persistPriceHistory(tick, persistedAttribution).catch((err) =>
            logger.error(`[engine] persistPriceHistory fail tickId=${tickId} assetId=${assetId}:`, err)
          )
        }
      } catch (err) {
        logger.error(`[engine] Erro no tick do ativo ${state.ticker} (${assetId}):`, err)
      }
    }

    // Heartbeat publicado a cada HEARTBEAT_EVERY ticks (motor está vivo)
    // Sessão canônica (PRE_OPENING/TRADING/CLOSING_CALL/AFTER_MARKET/CLOSED) — consumida pelo OrderService do Next.js
    if (this.tickCount % HEARTBEAT_EVERY === 0) {
      await this.healthService.publishTick(sessionType)
    }

    if (ticks.length > 0) {
      await this.redis.publish(REDIS_CHANNELS.MARKET_TICK, serializeTick(ticks))
    }

    // Atualizar mapa de deltas para L10_Correlation no próximo tick.
    // T3.1 — deltaPercent é o retorno TICK-A-TICK (currentPrice vs preço do tick
    // anterior do mesmo ativo), não o retorno vs close diário. Sem preço do tick
    // anterior (primeiro tick após restart) o delta é 0; nunca substituímos pelo
    // close diário silenciosamente.
    this.previousTickDeltas.clear()
    for (const [assetId, state] of this.assetStates) {
      if (state.isPaused) continue
      const tick = ticks.find(t => t.assetId === assetId)
      if (tick && state.currentPrice > 0) {
        const previousPrice = this.previousTickPrices.get(assetId)
        // Grupos de notícia ativos deste ativo, para a supressão de correlação da L10
        // (RB9 / critério 26). Derivado do estado VIVO de notícia, que L7 já decai e
        // filtra por `ticksRemaining` a cada tick — sem expiração paralela e sem risco
        // de grupo fantasma suprimindo correlação depois da notícia expirar.
        // ATENÇÃO: esta derivação é gêmea de `activeNewsGroupIds()` em
        // CorrelationLayer.ts e as duas TÊM de andar juntas. A duplicação é
        // deliberada: o critério 5 do item 021 fecha o diff deste arquivo neste bloco,
        // então não há import novo aqui. Quem alterar uma, altera a outra.
        const newsGroupIds = [
          ...new Set(
            (state.activeNewsImpacts ?? [])
              .filter((news) => news.ticksRemaining > 0 && !!news.correlationId)
              .map((news) => news.correlationId as string)
          ),
        ]
        this.previousTickDeltas.set(assetId, {
          deltaPercent: computeTickReturnDelta(state.currentPrice, previousPrice),
          cluster: state.cluster,
          state: state.state,
          ...(newsGroupIds.length > 0 ? { newsGroupIds } : {}),
        })
        // Grava o preço deste tick como base do retorno do PRÓXIMO tick.
        this.previousTickPrices.set(assetId, state.currentPrice)
      }
    }

    // Construir mapa de preços atuais para os engines de ordem
    const currentPrices: Record<string, number> = {}
    for (const state of this.assetStates.values()) {
      currentPrices[state.ticker] = state.currentPrice
    }

    // Processar ordens MARKET pendentes
    this.orderExecutor.processPendingMarketOrders(currentPrices).catch(err =>
      logger.error('[engine] OrderExecutor erro:', err)
    )

    // Verificar e executar ordens LIMIT/OCO
    this.orderMatcher.checkLimitOrders(currentPrices).catch(err =>
      logger.error('[engine] OrderMatcher erro:', err)
    )

    // Verificar ordens SCHEDULED no horário programado
    this.scheduledOrderRunner.checkScheduledOrders(currentPrices).catch(err =>
      logger.error('[engine] ScheduledOrderRunner erro:', err)
    )

    // Verificar margin calls de posições SHORT (a cada 5 ticks para não sobrecarregar)
    if (this.tickCount % 5 === 0) {
      this.marginCallChecker.checkMarginCalls(currentPrices).catch(err =>
        logger.error('[engine] MarginCallChecker erro:', err)
      )
    }

    // Juros de alavancagem: DESABILITADO no motor desde o refactor 2026-06-02.
    // Cobrador único = Next cron /api/cron/leverage-interest (idempotente por
    // (positionId, dia BRT) via LeverageService.accrueInterest). Manter ambos
    // cobrando causava double-charge (R8). LeverageInterestRunner permanece no
    // codebase apenas para referência/rollback; NÃO invocar aqui.
    void this.leverageInterestRunner

    // Sincronizar preços no banco a cada 10 ticks
    if (this.tickCount % 10 === 0) {
      this.updateAssetPrices().catch(console.error)
    }

    // SentimentWriter: cadencia propria (~6 ticks, ~60s). Independente do
    // updateAssetPrices (colunas disjuntas, sem transacao cruzada). Calcula via
    // SentimentCycle (congela em CLOSED) e grava heartbeat de sentimentUpdatedAt.
    this.sentimentWriter.tick({ tickCount: this.tickCount, sessionType }).catch(console.error)
    motorMetrics.observe('motor_tick_duration_ms', Date.now() - tickStartedMs)
  }

  /** Box-Muller transform para gerar N(0,1) */
  private gaussianNoise(): number {
    const u1 = Math.random()
    const u2 = Math.random()
    return Math.sqrt(-2 * Math.log(Math.max(u1, 1e-10))) * Math.cos(2 * Math.PI * u2)
  }

  private async persistPriceHistory(tick: MotorTick, attribution: AnyPriceAttribution | null): Promise<void> {
    try {
      if (attribution) {
        const parsed = parsePriceAttribution(attribution)
        if (!parsed.ok) {
          if (process.env.ATTRIBUTION_STRICT_MODE === 'true') {
            throw new Error(`ATTRIBUTION_SERIALIZATION_INVALID:${parsed.reason}`)
          }
          motorMetrics.inc('motor_price_attribution_missing_total')
          motorMetrics.inc('motor_price_attribution_missing_parse_total')
          attribution = {
            version: 2,
            tickId: `degraded:${tick.assetId}:${tick.timestamp}`,
            tickCount: 1,
            tickStartedAt: new Date(tick.timestamp).toISOString(),
            tickEndedAt: new Date(tick.timestamp).toISOString(),
            primaryEventId: null,
            primaryCause: 'rastro causal degradado',
            primaryLayer: null,
            confidence: 'baixa',
            explanation: 'O candle foi persistido, mas a atribuicao calculada nao passou no parser runtime.',
            primaryExplanation: 'Atribuicao degradada por falha de serializacao.',
            evidenceSentence: 'Nenhuma evidencia direta foi aceita pelo parser.',
            caveatSentence: 'Movimento deve ser tratado como degradado ate investigacao tecnica.',
            previousPrice: tick.close,
            enginePrice: tick.price,
            finalPrice: tick.price,
            engineDelta: 0,
            agentImpactPct: 0,
            agentDelta: 0,
            syntheticVolume: 0,
            pendingBuyVolume: 0,
            pendingSellVolume: 0,
            orderImbalance: 0,
            sessionType: tick.sessionType,
            layerContributions: [],
            causalEvents: [],
            appliedControls: [],
            qualityFlags: [parsed.qualityFlag],
            payloadBytes: 0,
            generatedAt: new Date(tick.timestamp).toISOString(),
          }
        }
      }
      // Task-012: enriquece o attribution com snapshot de sentimento antes de
      // gravar em price_history.attribution. O tick carrega sentimentScore e
      // sentimentLabel do AssetState (congelados em halt). A funcao decide
      // internamente se ha folga de bytes para componentes.
      if (attribution) {
        attribution = attachSentimentSnapshot(
          attribution,
          tick.sentimentScore ?? 0,
          tick.sentimentLabel ?? 'NEUTRAL',
        )
      }
      await this.createPriceHistory(tick, attribution)
    } catch (err) {
      if (attribution && String(err).includes('attribution')) {
        motorMetrics.inc('motor_price_attribution_missing_total')
        motorMetrics.inc('motor_price_attribution_missing_column_total')
        if (process.env.ATTRIBUTION_STRICT_MODE === 'true') {
          throw new Error('[engine] price_history.attribution indisponivel com ATTRIBUTION_STRICT_MODE=true')
        }
        logger.warn('[engine] price_history.attribution indisponivel; candle sera persistido sem coluna e a API marcara ATTRIBUTION_COLUMN_MISSING.')
        await this.createPriceHistory(tick, null)
        return
      }
      throw err
    }
  }

  private async createPriceHistory(tick: MotorTick, attribution: AnyPriceAttribution | null): Promise<void> {
    await this.prisma.priceHistory.create({
      data: {
        assetId: tick.assetId,
        timestamp: new Date(tick.timestamp),
        open: tick.open,
        high: tick.high,
        low: tick.low,
        close: tick.price,
        volume: BigInt(tick.volume),
        sessionType: tick.sessionType as any,
        source: 'MOTOR',
        ...(attribution ? { attribution: attribution as any } : {}),
      },
    })
  }

  private async updateAssetPrices(): Promise<void> {
    const updates = [...this.assetStates.values()].map(state => {
      // Fix B: NÃO ressincronizar closePrice com currentPrice a cada 10 ticks.
      // Esse rolling-anchor neutralizava o CB: a janela de detecção virava 20s
      // (~3.5% máximo de drift por janela) enquanto a deriva acumulada (que é o
      // que importa) ficava invisível. Agora closePrice é a âncora diária —
      // resetada apenas no PRE_OPENING (linha ~170).
      // Last-line guard: garante que o BigInt persistido nunca extrapole
      // MAX_DAILY_VOLUME (1e15), mesmo se state.volume estiver corrompido por
      // estado em memoria antigo nao migrado.
      const safeVolume = Math.max(0, Math.min(state.volume, MAX_DAILY_VOLUME))
      if (!Number.isFinite(state.volume) || state.volume > MAX_DAILY_VOLUME) {
        logger.warn(`[engine] volume out-of-range ticker=${state.ticker} raw=${state.volume} clamped=${safeVolume}`)
        state.volume = safeVolume
      }
      return this.prisma.asset.update({
        where: { id: state.id },
        data: {
          currentPrice: state.currentPrice,
          // Persistir openPrice para manter consistência com o cálculo de %
          // exibido no /mercado (usa DB openPrice). Sem isso, restore-from-seed
          // ou outras operações admin que alteram DB.openPrice criam divergência
          // entre o % da página e o % do SSE do motor.
          openPrice: state.openPrice,
          // C3 (06-18): persistir a ÂNCORA DIÁRIA (state.closePrice), não re-sincronizar
          // com currentPrice. NÃO viola o "Fix B" acima: aqui gravamos o valor estável da
          // âncora (que só muda no rollover PRE_OPENING, no warm-start fora-da-banda, em
          // admin adjust ou auto-recovery), não o currentPrice. Sem isto, a re-ancora em
          // memória some no restart (recria freeze) e o DB.closePrice diverge do motor/SSE
          // (a API /mercado calcula % com DB.closePrice).
          closePrice: state.closePrice,
          volume: BigInt(safeVolume),
        },
      })
    })
    await Promise.allSettled(updates)
  }

  private async processFills(
    fills: { filledOrderId: string; executedPrice: number; quantity: number }[],
    _state: AssetState
  ): Promise<void> {
    for (const fill of fills) {
      const order = await this.prisma.order.update({
        where: { id: fill.filledOrderId },
        data: {
          status: 'FILLED',
          executedPrice: fill.executedPrice,
        },
        select: { userId: true },
      })
      // Notificar ORDER_EXECUTED
      this.notifyOrderExecuted(fill.filledOrderId, fill.executedPrice, order.userId).catch(
        console.error
      )
      logger.info(`[engine] Ordem ${fill.filledOrderId} executada @ ${fill.executedPrice}`)
    }
  }

  // ─── Notificações Redis ──────────────────────────────────────────────────

  private async notifyCircuitBreaker(
    assetId: string,
    ticker: string,
    variationPct: number,
    resumeAt: number,
    sessionType: SessionType,
    haltDurationSeconds: number,
  ): Promise<void> {
    const haltReason = 'CIRCUIT_BREAKER'

    // 1. Persistir halt no banco com timestamp de expiração — sincroniza OrderService e
    //    permite startup cleanup baseado em expiração (sem depender de processo vivo).
    await this.persistHaltState(assetId, true, haltReason, new Date(resumeAt))

    // 2. Publicar evento circuit-breaker no Redis (consumido por outros serviços)
    const notification = {
      type: 'CIRCUIT_BREAKER',
      assetId,
      ticker,
      timestamp: Date.now(),
      haltDurationSeconds,
      resumeAt,
      variationPct: parseFloat(variationPct.toFixed(2)),
      haltReason,
    }
    await this.redis.publish('notifications:circuit-breaker', JSON.stringify(notification))
    // Métrica: total de ativações do circuit breaker (consumida pelo admin dashboard)
    await this.redis.incr('motor:metrics:circuit_breaker_activations').catch(() => {})
    logger.warn(`[engine] CIRCUIT_BREAKER publicado para ${ticker} (${variationPct.toFixed(2)}% — retomada em ${new Date(resumeAt).toISOString()})`)

    // 3. Notificar usuários com posições no ativo suspenso (in-app + push)
    await this.notifyUsersWithPositions(assetId, ticker, resumeAt, variationPct)

    // 4. Publicar halt tick para SSE chegar ao frontend em tempo real
    const state = this.assetStates.get(assetId)
    if (state) {
      const haltTick = buildHaltTick(state, sessionType, haltReason, resumeAt)
      await this.redis.publish(REDIS_CHANNELS.MARKET_TICK, serializeTick([haltTick]))
    }
  }

  /** Persiste isHalted, haltReason e haltedUntil no banco de dados. */
  private async persistHaltState(
    assetId: string,
    isHalted: boolean,
    haltReason: string | null,
    haltedUntil: Date | null = null
  ): Promise<void> {
    try {
      await this.prisma.asset.update({
        where: { id: assetId },
        data: { isHalted, haltReason, haltedUntil },
      })
    } catch (err) {
      logger.error(`[engine] Falha ao persistir halt state para ${assetId}:`, err)
    }
  }

  /** Notifica usuários que possuem posições no ativo suspenso. */
  private async notifyUsersWithPositions(
    assetId: string,
    ticker: string,
    resumeAt: number,
    variationPct: number,
  ): Promise<void> {
    try {
      const positions = await this.prisma.position.findMany({
        where: { assetId, quantity: { gt: 0 } },
        select: { userId: true },
        distinct: ['userId'],
      })

      const resumeAtIso = new Date(resumeAt).toISOString()
      const resumeMin = Math.ceil((resumeAt - Date.now()) / 60_000)

      if (positions.length > 0) {
        // Persistir notificações diretamente no banco — Supabase Realtime broadcast
        // para clientes conectados + push service lê da tabela notifications.
        // Redis publish para notifications:{userId} não tem consumer no Next.js,
        // então a persistência direta é o caminho correto.
        await this.prisma.notification.createMany({
          data: positions.map(({ userId }: { userId: string }) => ({
            userId,
            type: 'CIRCUIT_BREAKER' as any,
            title: `Ativo ${ticker} suspenso`,
            body: `Negociação interrompida por variação de ${variationPct.toFixed(1)}%. Retomada em ~${resumeMin} min.`,
            data: { ticker, resumeAt: resumeAtIso, variationPct },
          })),
        })
        logger.info(`[engine] CIRCUIT_BREAKER: ${positions.length} notificações criadas para ${ticker}`)
      }
    } catch (err) {
      logger.error(`[engine] Falha ao notificar usuários sobre CB de ${ticker}:`, err)
    }
  }

  private async notifyOrderExecuted(
    orderId: string,
    executedPrice: number,
    userId: string
  ): Promise<void> {
    const notification = {
      type: 'ORDER_EXECUTED',
      orderId,
      executedPrice,
      userId,
      timestamp: Date.now(),
    }
    await this.redis.publish('notifications:order-executed', JSON.stringify(notification))
  }

  // ─── Métodos de controle admin ───────────────────────────────────────────

  injectNewsImpact(assetId: string, magnitude: number, durationTicks: number, context: Partial<ActiveNewsImpact> = {}): void {
    const state = this.assetStates.get(assetId)
    if (!state) return

    // Sanitização defensiva: clampa magnitude em [-1, 1] e rejeita NaN/Infinity.
    // L10 usa `newsImpact !== 0 && newsImpactTicks > 0` como flag de "notícia ativa"
    // para relaxar o circuit breaker — valores absurdos não podem entrar.
    if (!Number.isFinite(magnitude) || !Number.isFinite(durationTicks)) return
    const clampedMagnitude = Math.max(-1, Math.min(1, magnitude))
    const clampedTicks = Math.max(0, Math.min(200, Math.floor(durationTicks || NEWS_IMPACT_DURATION_TICKS)))
    const newsId = context.newsId
    const qualityFlags = [...new Set([...(context.qualityFlags ?? []), ...(newsId ? [] : ['NEWS_WITHOUT_ID' as const])])]

    const currentNewsImpacts = state.activeNewsImpacts ?? []
    if (newsId && currentNewsImpacts.some((news) => news.newsId === newsId)) {
      motorMetrics.inc('news_injection_duplicate_total')
      logger.info(`[engine] INJECT_NEWS duplicado ignorado assetId=${assetId} newsId=${newsId}`)
      return
    }

    state.newsImpact = clampedMagnitude
    state.newsImpactTicks = clampedTicks
    state.newsCbGraceTicks = 0  // nova noticia: zera grace residual (sera renovado ao expirar)
    const mergedNewsImpacts = [
      {
        newsId,
        title: context.title?.slice(0, 160),
        source: context.source?.slice(0, 80),
        impactCategory: context.impactCategory,
        sentiment: context.sentiment,
        publishedAt: context.publishedAt,
        correlationId: context.correlationId ?? newsId,
        magnitude: clampedMagnitude,
        durationTicks: clampedTicks,
        ticksRemaining: clampedTicks,
        qualityFlags,
      },
      ...currentNewsImpacts,
    ]
    state.activeNewsImpacts = mergedNewsImpacts.slice(0, 5)

    // D4 (06-18): se a fila saturou e algum item foi DESCARTADO pelo slice, marca o item
    // RECEM-INJETADO (index 0, o que causou a saturacao) como agregado. Antes marcava o
    // sobrevivente mais antigo (index 4 — um item VIVO), rotulando o item errado, e ainda
    // disparava com a fila em exatamente 5 (sem descarte real).
    if (mergedNewsImpacts.length > 5 && state.activeNewsImpacts[0]) {
      state.activeNewsImpacts[0].qualityFlags = [
        ...new Set([...state.activeNewsImpacts[0].qualityFlags, 'NEWS_QUEUE_AGGREGATED' as const]),
      ]
    }
  }

  /** Resolve ticker (ex: 'REG3') para o assetId (UUID) interno do engine. */
  findAssetIdByTicker(ticker: string): string | undefined {
    for (const [id, state] of this.assetStates) {
      if (state.ticker === ticker) return id
    }
    return undefined
  }

  pauseAsset(assetId: string, haltReason?: string | null): void {
    const state = this.assetStates.get(assetId)
    if (state) {
      state.isPaused = true
      state.haltReason = haltReason ?? null
      state.haltResumeAt = null  // Halt admin não tem retomada automática determinística
    }
  }

  resumeAsset(assetId: string): void {
    const state = this.assetStates.get(assetId)
    if (state) {
      state.isPaused = false
      state.haltReason = null
      state.haltResumeAt = null
      // M063-halt — Limpar campos de congelamento de sentimento na retomada admin
      state.sentimentFrozenAtTick = undefined
      state.sentimentFrozenScore = undefined
      state.sentimentFrozenLabel = undefined
    }
  }

  adjustPrice(assetId: string, newPrice: number, context?: { adminId?: string; reason?: string }): void {
    const state = this.assetStates.get(assetId)
    if (!state) return
    // O salto old→new acontece entre ticks e sumiria da atribuição (o próximo
    // tick já parte de newPrice). Registrar como ajuste pendente garante que a
    // análise de valor veja ADMIN_ACTION como causa direta, com o motivo real.
    const pending = this.pendingAdminAdjustments.get(assetId) ?? []
    pending.push({
      previousPrice: state.currentPrice,
      newPrice,
      occurredAt: new Date().toISOString(),
      adminId: context?.adminId,
      reason: context?.reason,
      actionType: 'ADJUST_PRICE',
    })
    this.pendingAdminAdjustments.set(assetId, pending)
    state.currentPrice = newPrice
    state.closePrice = newPrice  // Reset âncora para evitar circuit breaker imediato
    // 11-22: o ajuste admin e uma referencia nova tambem para o teto diario
    // (dailyHardCap.ts, relativo a openPrice). Sem isto, um ajuste para longe da
    // abertura deixaria o preco fora da banda e o teto so aceitaria movimentos DE
    // VOLTA para o preco antigo (ex.: corrigir URU3 258 -> 40 e ele subir de novo).
    state.openPrice = newPrice
  }

  async haltAll(): Promise<number> {
    // Caminho duravel DB-first (Task 003): persistir ANTES de mutar memoria. Se a
    // persistencia falhar, NAO altera state (evita pausa fantasma so-em-memoria) e
    // re-lanca para o caller logar (Zero Silencio). Idempotente: where isHalted=false
    // ignora ativos ja suspensos (preserva halts de CIRCUIT_BREAKER e HALT_ASSET).
    try {
      await this.prisma.asset.updateMany({
        where: { isHalted: false },
        data: { isHalted: true, haltReason: 'HALT_ALL', haltedUntil: null },
      })
    } catch (err) {
      logger.error(`[engine] HALT_ALL: falha ao persistir, memoria intacta: ${(err as Error).message}`)
      throw err
    }

    let count = 0
    for (const state of this.assetStates.values()) {
      if (!state.isPaused) {
        state.isPaused = true
        state.haltReason = 'HALT_ALL'
        state.haltResumeAt = null
        count++
      }
    }
    logger.warn(`[engine] HALT_ALL: ${count} ativos pausados (DB + memoria)`)
    return count
  }

  async resumeAll(): Promise<number> {
    // Caminho duravel DB-first (Task 003): retoma APENAS halts de admin
    // (haltReason='HALT_ALL'). Suspensoes de CIRCUIT_BREAKER NUNCA sao limpas por um
    // resume operacional (CB e protecao automatica de risco). Persistir antes da
    // memoria; em falha, manter state e re-lancar (Zero Silencio).
    try {
      await this.prisma.asset.updateMany({
        where: { haltReason: 'HALT_ALL' },
        data: { isHalted: false, haltReason: null, haltedUntil: null },
      })
    } catch (err) {
      logger.error(`[engine] RESUME_ALL: falha ao persistir, memoria intacta: ${(err as Error).message}`)
      throw err
    }

    let count = 0
    for (const state of this.assetStates.values()) {
      if (state.isPaused && state.haltReason === 'HALT_ALL') {
        state.isPaused = false
        state.haltReason = null
        state.haltResumeAt = null
        // M063-halt — Limpar campos de congelamento de sentimento na retomada global
        state.sentimentFrozenAtTick = undefined
        state.sentimentFrozenScore = undefined
        state.sentimentFrozenLabel = undefined
        count++
      }
    }
    logger.info(`[engine] RESUME_ALL: ${count} ativos retomados (DB + memoria)`)
    return count
  }

  // ─── Debug / Admin (T-009) ───────────────────────────────────────────────

  /**
   * Retorna contribuição de cada camada por ticker no último tick processado.
   * Usado por `GET /api/v1/market/engine/layers-debug` (admin only).
   *
   * @param ticker Opcional: filtrar por ativo. Se omitido, retorna todos.
   */
  async getLayersDebug(ticker?: string): Promise<Record<string, unknown>> {
    const runtimeConfig = await this.layerRuntimeConfig.getConfig()
    if (ticker) {
      const result = this.lastLayerResults.get(ticker)
      const state  = [...this.assetStates.values()].find(s => s.ticker === ticker)
      if (!result || !state) return {}
      const params = runtimeConfig.clusterParams[state.cluster] ?? getClusterParams(state.cluster)
      return {
        ticker,
        currentPrice:     state.currentPrice,
        cluster:          state.cluster,
        runtimeConfig: {
          source: runtimeConfig.source,
          updatedAt: runtimeConfig.updatedAt,
          updatedBy: runtimeConfig.updatedBy,
          diagnostics: runtimeConfig.diagnostics,
          params,
        },
        isPaused:         state.isPaused,
        dailyVolAccum:    state.dailyVolAccum ?? 0,
        sigmaMultiplier:  state.dailySigmaMultiplier ?? 1.0,
        ofiState:         state.ofiState ?? 0,
        variance:         state.variance,
        halted:           result.halted,
        layers:           result.layerResults,
        // M063-halt — Sentimento na resposta da API (congelado quando ativo pausado)
        sentimentScore:   state.sentimentFrozenScore ?? state.sentimentScore,
        sentimentLabel:   state.sentimentFrozenLabel ?? state.sentimentLabel,
        sentimentFrozen:  state.sentimentFrozenAtTick !== undefined,
      }
    }

    const out: Record<string, unknown> = {}
    for (const [t, result] of this.lastLayerResults) {
      const state = [...this.assetStates.values()].find(s => s.ticker === t)
      const params = state
        ? (runtimeConfig.clusterParams[state.cluster] ?? getClusterParams(state.cluster))
        : null
      out[t] = {
        ticker:          t,
        currentPrice:    state?.currentPrice,
        cluster:         state?.cluster,
        runtimeConfig: {
          source: runtimeConfig.source,
          updatedAt: runtimeConfig.updatedAt,
          updatedBy: runtimeConfig.updatedBy,
          diagnostics: runtimeConfig.diagnostics,
          params,
        },
        isPaused:        state?.isPaused ?? false,
        dailyVolAccum:   state?.dailyVolAccum ?? 0,
        sigmaMultiplier: state?.dailySigmaMultiplier ?? 1.0,
        ofiState:        state?.ofiState ?? 0,
        variance:        state?.variance,
        halted:          result.halted,
        layers:          result.layerResults,
        // M063-halt — Sentimento na resposta da API (congelado quando ativo pausado)
        sentimentScore:  state ? (state.sentimentFrozenScore ?? state.sentimentScore) : undefined,
        sentimentLabel:  state ? (state.sentimentFrozenLabel ?? state.sentimentLabel) : undefined,
        sentimentFrozen: state ? state.sentimentFrozenAtTick !== undefined : false,
      }
    }
    return out
  }

  /**
   * Retorna histórico OFI do ticker (últimos 100 pontos).
   * Usado por `GET /api/v1/assets/:ticker/ofi-history`.
   */
  async getOfiHistory(ticker: string): Promise<{ timestamp: number; ofi: number }[]> {
    try {
      const raw = await this.redis.lrange(`ofi:history:${ticker}`, 0, 99)
      return raw.map(r => JSON.parse(r) as { timestamp: number; ofi: number })
    } catch {
      return []
    }
  }
}
