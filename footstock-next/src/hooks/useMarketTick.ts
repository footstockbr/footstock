'use client'

import { useMarketStream } from '@/contexts/market-stream-context'
import type { MarketStreamState, ConnectionState } from './useAllMarketTicks'

export interface MarketTick {
  ticker: string
  bid: number
  ask: number
  spread: number
  lastPrice: number
  change24h: number
  isHalted: boolean
  haltReason?: string | null
  estimatedResume?: string | null
  timestamp: number
  state: MarketStreamState
  delayed: boolean
  delayMs: number
  snapshotAgeMs: number | null
  isStale: boolean
}

export interface UseMarketTickResult {
  tick: MarketTick | null
  connectionState: ConnectionState
  isBuffering: boolean
  isOffline: boolean
  error: Error | null
  reconnect: () => void
}

export function useMarketTick(ticker: string): UseMarketTickResult {
  const { entries, ...connection } = useMarketStream()
  const entry = entries.get(ticker)
  return {
    ...connection,
    tick: entry?.tick ?? null,
    isBuffering: entry?.buffering ?? false,
  }
}
