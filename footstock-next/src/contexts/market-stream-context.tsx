'use client'

import { createContext, useContext, useState, useSyncExternalStore, type ReactNode } from 'react'
import { createMarketStream } from '@/lib/market-stream-store'

const MarketStreamContext = createContext<ReturnType<typeof createMarketStream> | null>(null)
const idleStream = createMarketStream()
const noopSubscribe = () => () => {}

export function MarketStreamProvider({ children }: { children: ReactNode }) {
  const [stream] = useState(createMarketStream)
  return <MarketStreamContext.Provider value={stream}>{children}</MarketStreamContext.Provider>
}

export function useMarketStream() {
  const stream = useContext(MarketStreamContext)
  const source = stream ?? idleStream
  const snapshot = useSyncExternalStore(stream?.subscribe ?? noopSubscribe, source.getSnapshot, source.getServerSnapshot)
  return { ...snapshot, reconnect: source.reconnect }
}
