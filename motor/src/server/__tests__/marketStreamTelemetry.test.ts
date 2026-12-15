import { startMarketStreamTelemetry } from '../marketStreamTelemetry'
import { logger, motorMetrics } from '../../utils/logger'

test('publica contagens agregadas por intervalo e registra a janela parcial ao parar', () => {
  jest.useFakeTimers()
  const info = jest.spyOn(logger, 'info').mockImplementation(() => logger)
  const stop = startMarketStreamTelemetry('fixture-replica')
  try {
    motorMetrics.inc('market_stream_bearer_total', 3)
    motorMetrics.inc('market_stream_query_total')
    motorMetrics.setGauge('market_stream_active_total', 2)
    motorMetrics.observe('market_stream_duration_ms', 4200)
    jest.advanceTimersByTime(60_000)

    expect(info).toHaveBeenLastCalledWith('[marketStream] métricas agregadas', expect.objectContaining({
      event: 'market_stream_metrics',
      replica: 'fixture-replica',
      intervalMs: 60_000,
      active: 2,
      counters: expect.objectContaining({ market_stream_bearer_total: 3, market_stream_query_total: 1 }),
      recentDurationP95Ms: 4200,
    }))
    motorMetrics.inc('market_stream_unauthorized_total', 2)
    jest.advanceTimersByTime(5000)
    stop()
    expect(info).toHaveBeenLastCalledWith('[marketStream] métricas agregadas', expect.objectContaining({
      intervalMs: 5000,
      counters: expect.objectContaining({ market_stream_bearer_total: 0, market_stream_unauthorized_total: 2 }),
    }))
    jest.advanceTimersByTime(60_000)
    expect(info).toHaveBeenCalledTimes(2)
  } finally {
    stop()
    info.mockRestore()
    jest.useRealTimers()
  }
})
