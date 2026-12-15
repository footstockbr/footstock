'use client'

import { useMarketTick } from '@/hooks/useMarketTick'

export function useMarketTickTimeout(ticker: string) {
  const { tick, isBuffering, isOffline, error, reconnect } = useMarketTick(ticker)
  return { tick, isTimedOut: isOffline || Boolean(tick?.isStale && !isBuffering), isBuffering, error, reconnect }
}
