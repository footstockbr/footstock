import { logger, motorMetrics } from '../utils/logger'

const STREAM_METRICS_INTERVAL_MS = 60_000
const COUNTERS = [
  'market_stream_bearer_total',
  'market_stream_query_total',
  'market_stream_limited_total',
  'market_stream_unauthorized_total',
  'market_stream_redis_errors_total',
  'market_stream_tick_emitted_total',
] as const

function percentile95(samples: number[]): number | null {
  if (!samples.length) return null
  const sorted = [...samples].sort((a, b) => a - b)
  return sorted[Math.ceil(sorted.length * 0.95) - 1]
}

export function startMarketStreamTelemetry(replica: string): () => void {
  let previous = motorMetrics.snapshot()
  let startedAt = Date.now()
  let active = true
  const publish = () => {
    const now = Date.now()
    const current = motorMetrics.snapshot()
    const counters = Object.fromEntries(COUNTERS.map((name) => [
      name,
      Number(current[name] ?? 0) - Number(previous[name] ?? 0),
    ]))
    const durations = current.market_stream_duration_ms
    logger.info('[marketStream] métricas agregadas', {
      event: 'market_stream_metrics',
      replica,
      intervalMs: now - startedAt,
      allowQueryToken: process.env.MOTOR_MARKET_STREAM_ALLOW_QUERY_TOKEN !== 'false',
      active: current.market_stream_active_total ?? 0,
      counters,
      recentDurationP95Ms: Array.isArray(durations) ? percentile95(durations) : null,
    })
    previous = current
    startedAt = now
  }
  const timer = setInterval(publish, STREAM_METRICS_INTERVAL_MS)
  timer.unref()
  return () => {
    if (!active) return
    active = false
    clearInterval(timer)
    publish()
  }
}
