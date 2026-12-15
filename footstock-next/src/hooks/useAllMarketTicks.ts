'use client'

import { useMemo } from 'react'
import { useMarketStream } from '@/contexts/market-stream-context'

export type MarketStreamState = 'LIVE' | 'DELAYED' | 'BUFFERING'
export type ConnectionState = 'connecting' | 'open' | 'error' | 'closed'

export interface MarketTickItem {
  lastPrice: number
  change24h: number
  isHalted: boolean
  haltedUntil: number | null
  timestamp: number
  state: MarketStreamState
  delayed: boolean
  delayMs: number
  snapshotAgeMs: number | null
  isStale: boolean
}

export type MarketTickMap = Record<string, MarketTickItem>

export interface UseAllMarketTicksResult {
  ticks: MarketTickMap
  connectionState: ConnectionState
  isBuffering: boolean
  isOffline: boolean
  error: Error | null
  reconnect: () => void
}

export function useAllMarketTicks(): UseAllMarketTicksResult {
  const { entries, ...connection } = useMarketStream()
  const data = useMemo(() => {
    const ticks: MarketTickMap = Object.create(null)
    let isBuffering = false
    for (const [ticker, { tick, buffering }] of entries) {
      isBuffering ||= buffering
      if (!tick) continue
      ticks[ticker] = {
        lastPrice: tick.lastPrice,
        change24h: tick.change24h,
        isHalted: tick.isHalted,
        haltedUntil: tick.estimatedResume ? Date.parse(tick.estimatedResume) : null,
        timestamp: tick.timestamp,
        state: tick.state,
        delayed: tick.delayed,
        delayMs: tick.delayMs,
        snapshotAgeMs: tick.snapshotAgeMs,
        isStale: tick.isStale,
      }
    }
    return { ticks, isBuffering }
  }, [entries])
  return { ...connection, ...data }
}
