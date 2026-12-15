// ============================================================================
// FootStock Motor — SSE Endpoint /stream/market
// Subscreve no canal Redis market:tick e faz stream para o cliente.
// Migrado do Vercel (footstock-next) para o motor em 2026-05-06.
// Item 006: gate JWT + DELAY_BY_PLAN via PriceBuffer.
// ============================================================================

import type { IncomingMessage, ServerResponse } from 'http'
import { RedisClientService } from '../../services/RedisClientService'
import { REDIS_CHANNELS } from '../../types/events.types'
import { logger, motorMetrics } from '../../utils/logger'
import { verifyJwt, JwtVerifyError, extractTokenFromRequest } from '../../lib/auth'
import { tryAcquireSseSlot, releaseSseSlot } from '../sseConnectionLimiter'
import { PriceBuffer } from '../../lib/PriceBuffer'
import { DELAY_BY_PLAN } from '../../constants/delays'
import type { MarketTickEvent, MarketStreamTick, MarketStreamPayload } from '../../types/events.types'

const HEARTBEAT_INTERVAL_MS = 15_000
const MAX_STREAM_AGE_MS = 5 * 60_000
let activeMarketStreams = 0

const ALLOWED_ORIGINS = [
  'https://footstock.com.br',
  'https://www.footstock.com.br',
  'https://stream.footstock.com.br',
  'https://app.footstock.com.br',
]

function isAllowedOrigin(origin: string | undefined): boolean {
  if (!origin) return false
  if (ALLOWED_ORIGINS.includes(origin)) return true
  if (origin.startsWith('https://') && origin.endsWith('.footstock.com.br')) return true
  return false
}

function setCorsHeaders(res: ServerResponse, origin: string | undefined): void {
  const allowOrigin = origin && isAllowedOrigin(origin) ? origin : ALLOWED_ORIGINS[0]
  res.setHeader('Access-Control-Allow-Origin', allowOrigin)
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization')
  res.setHeader('Access-Control-Expose-Headers', 'Retry-After')
  res.setHeader('Vary', 'Origin')
}

export function handleMarketStream(req: IncomingMessage, res: ServerResponse): void {
  const origin = req.headers.origin

  if (req.method === 'OPTIONS') {
    setCorsHeaders(res, origin)
    res.writeHead(204)
    res.end()
    return
  }

  if (req.method !== 'GET') {
    setCorsHeaders(res, origin)
    res.writeHead(405, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: 'Method not allowed' }))
    return
  }

  // ─── Auth gate (item 006) ────────────────────────────────────────────────
  const fromBearer = req.headers.authorization?.startsWith('Bearer ') ?? false
  const allowQueryToken = process.env.MOTOR_MARKET_STREAM_ALLOW_QUERY_TOKEN !== 'false'
  let payload: ReturnType<typeof verifyJwt>
  try {
    payload = verifyJwt(fromBearer || allowQueryToken ? extractTokenFromRequest(req) : null)
    if (!Number.isSafeInteger(payload.exp)) {
      throw new JwtVerifyError('invalid_shape', 'Invalid expiration for market stream')
    }
  } catch (e) {
    motorMetrics.inc('market_stream_unauthorized_total')
    setCorsHeaders(res, origin)
    res.writeHead(401, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        error: 'unauthorized',
        code: e instanceof JwtVerifyError ? e.code : 'unknown',
      })
    )
    return
  }
  const delayMs = DELAY_BY_PLAN[payload.planType]
  // ──────────────────────────────────────────────────────────────────────────

  // S6: cap global de conexoes SSE (apos auth, antes de aceitar). 429 se esgotado.
  if (!tryAcquireSseSlot()) {
    motorMetrics.inc('market_stream_limited_total')
    setCorsHeaders(res, origin)
    res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '5' })
    res.end(JSON.stringify({ error: 'too_many_connections' }))
    return
  }

  const openedAt = Date.now()
  const expiresAt = Math.min(payload.exp * 1000, openedAt + MAX_STREAM_AGE_MS)
  motorMetrics.inc(fromBearer ? 'market_stream_bearer_total' : 'market_stream_query_total')
  setCorsHeaders(res, origin)

  const headers: Record<string, string> = {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-store, must-revalidate',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
    'X-Content-Type-Options': 'nosniff',
  }

  // S6: se a montagem inicial falhar (socket morto antes do wiring do cleanup), libera o
  // slot adquirido para nao vazar — cleanup so assume apos os listeners abaixo.
  try {
    res.writeHead(200, headers)
    // Envia comment inicial para estabilizar conexão
    res.write(': connected\n\n')
  } catch {
    releaseSseSlot()
    return
  }
  motorMetrics.setGauge('market_stream_active_total', ++activeMarketStreams)

  let closed = false
  let subscriber: ReturnType<typeof RedisClientService.createSubscriber> | null = null
  let heartbeat: ReturnType<typeof setInterval> | null = null
  const expiry = setTimeout(cleanup, Math.max(0, expiresAt - Date.now()))
  const priceBuffer = new PriceBuffer()

  function cleanup(): void {
    if (closed) return
    closed = true
    releaseSseSlot()  // S6: devolve o slot adquirido (cleanup roda uma unica vez)
    clearTimeout(expiry)
    motorMetrics.setGauge('market_stream_active_total', --activeMarketStreams)
    motorMetrics.observe('market_stream_duration_ms', Date.now() - openedAt)
    if (heartbeat) {
      clearInterval(heartbeat)
      heartbeat = null
    }
    if (subscriber) {
      subscriber.unsubscribe(REDIS_CHANNELS.MARKET_TICK).catch(() => null)
      subscriber.quit().catch(() => null)
      subscriber = null
    }
    try { res.end() } catch { /* noop */ }
  }

  // Heartbeat a cada 15s para evitar timeout de proxy (Cloudflare etc.)
  heartbeat = setInterval(() => {
    if (closed) return
    try {
      res.write(': heartbeat\n\n')
    } catch {
      cleanup()
    }
  }, HEARTBEAT_INTERVAL_MS)

  // Cleanup quando cliente desconecta
  res.on('close', cleanup)
  req.on('error', cleanup)
  res.on('error', cleanup)

  try {
    subscriber = RedisClientService.createSubscriber()

    subscriber.on('error', (err: Error) => {
      logger.error('[marketStream] Redis subscriber error:', err.message)
      if (!closed) {
        motorMetrics.inc('market_stream_redis_errors_total')
        try {
          res.write(`event: error\ndata: ${JSON.stringify({ code: 'STREAM_UNAVAILABLE', message: 'Serviço de streaming temporariamente indisponível.' })}\n\n`)
        } catch { /* noop */ }
        cleanup()
      }
    })

    subscriber.on('message', async (channel: string, message: string) => {
      if (channel !== REDIS_CHANNELS.MARKET_TICK || closed) return
      try {
        const event = JSON.parse(message) as MarketTickEvent
        // P0: nunca retransmitir payload bruto em caminhos de falha
        if (!event.ticks || !Array.isArray(event.ticks)) return

        // T7 — Versionar buffer de mercado com snapshot completo (OHLCV + OFI + book + variação)
        for (const tick of event.ticks) {
          await priceBuffer.push(tick.ticker, tick, tick.timestamp)
        }

        // T8 — Resolve delayed snapshots per plan e enriquece com estado/metadados
        const emittedAt = Date.now()
        const streamTicks: MarketStreamTick[] = []
        for (const tick of event.ticks) {
          const delayed = await priceBuffer.getDelayed(tick.ticker, delayMs)
          if (!delayed) {
            // Buffer frio: emitir BUFFERING sem preço, sem fallback para realtime
            motorMetrics.inc('market_stream_buffering_total')
            motorMetrics.inc('market_stream_delay_fallback_blocked_total')
            streamTicks.push({
              assetId: tick.assetId,
              ticker: tick.ticker,
              state: 'BUFFERING',
              delayed: delayMs > 0,
              delayMs,
              price: null,
              change: null,
              changePercent: null,
              timestamp: null,
              snapshotAgeMs: null,
              bufferVersion: 2,
            })
            continue
          }

          const snapshotAgeMs = emittedAt - delayed.timestamp
          motorMetrics.observe('market_stream_snapshot_age_ms', snapshotAgeMs)
          const state: MarketStreamTick['state'] = delayMs === 0 ? 'LIVE' : 'DELAYED'
          streamTicks.push({
            ...delayed,
            state,
            delayed: delayMs > 0,
            delayMs,
            snapshotAgeMs,
            bufferVersion: 2,
          })
        }

        if (closed || Date.now() >= expiresAt) {
          cleanup()
          return
        }
        if (streamTicks.length > 0) {
          motorMetrics.inc('market_stream_tick_emitted_total', streamTicks.length)
          const output: MarketStreamPayload = {
            type: 'TICK',
            timestamp: emittedAt,
            ticks: streamTicks,
          }
          res.write(`data: ${JSON.stringify(output)}\n\n`)
        }
      } catch (err) {
        logger.error('[marketStream] Falha ao processar tick:', err instanceof Error ? err.message : err)
        if (!closed) {
          try {
            res.write(`event: error\ndata: ${JSON.stringify({ code: 'TICK_PROCESSING_ERROR', message: 'Serviço de streaming temporariamente indisponível.' })}\n\n`)
          } catch {
            cleanup()
          }
        }
      }
    })

    subscriber.subscribe(REDIS_CHANNELS.MARKET_TICK).catch((err: unknown) => {
      logger.error('[marketStream] Falha ao subscrever no Redis:', err instanceof Error ? err.message : err)
      if (!closed) {
        motorMetrics.inc('market_stream_redis_errors_total')
        try {
          res.write(`event: error\ndata: ${JSON.stringify({ code: 'STREAM_UNAVAILABLE', message: 'Serviço de streaming indisponível.' })}\n\n`)
        } catch { /* noop */ }
        cleanup()
      }
    })
  } catch (err) {
    logger.error('[marketStream] Erro ao inicializar subscriber:', err instanceof Error ? err.message : err)
    motorMetrics.inc('market_stream_redis_errors_total')
    cleanup()
  }
}
