import { fetchMotorToken, MarketStreamHttpError } from './motor-token-client'
import { readMarketStream } from './market-stream-transport'
import type { MarketTick } from '@/hooks/useMarketTick'
import type { ConnectionState, MarketStreamState } from '@/hooks/useAllMarketTicks'

const PRICE_STALE_MS = 30_000
const TRANSPORT_SILENCE_MS = 45_000
const TOKEN_REQUEST_TIMEOUT_MS = 10_000
const TOKEN_REFRESH_LEAD_MS = 60_000
const RETRY_MAX_MS = 30_000

interface RawTick {
  ticker: string
  state: MarketStreamState
  delayed: boolean
  delayMs: number
  price: number | null
  changePercent: number | null
  timestamp: number | null
  snapshotAgeMs: number | null
  isHalted?: boolean
  haltReason?: string | null
  estimatedResume?: number | null
}

interface Entry {
  tick: MarketTick | null
  receivedAt: number
  buffering: boolean
}

interface StreamSnapshot {
  entries: ReadonlyMap<string, Entry>
  connectionState: ConnectionState
  isOffline: boolean
  error: Error | null
}

const initialSnapshot: StreamSnapshot = {
  entries: new Map(),
  connectionState: 'connecting',
  isOffline: false,
  error: null,
}

type Timer = ReturnType<typeof setTimeout>

export function createMarketStream() {
  const listeners = new Set<() => void>()
  let snapshot = initialSnapshot
  let tokenRequest: AbortController | null = null
  let stream: AbortController | null = null
  let refreshTimer: Timer | undefined
  let retryTimer: Timer | undefined
  let watchdog: Timer | undefined
  let expiryTimer: Timer | undefined
  let freshnessTimer: Timer | undefined
  let scope: string | undefined
  let expiresAt = 0
  let failures = 0
  let refreshedAfterUnauthorized = false
  let denied = false

  function publish(update: Partial<StreamSnapshot>) {
    snapshot = { ...snapshot, ...update }
    listeners.forEach((listener) => listener())
  }

  function scheduleFreshness() {
    clearTimeout(freshnessTimer)
    let nextExpiry = Infinity
    for (const { tick, receivedAt } of snapshot.entries.values()) {
      if (tick && !tick.isStale) nextExpiry = Math.min(nextExpiry, receivedAt + PRICE_STALE_MS)
    }
    if (Number.isFinite(nextExpiry)) {
      freshnessTimer = setTimeout(markStalePrices, Math.max(0, nextExpiry - Date.now()))
    }
  }

  function markStalePrices() {
    const now = Date.now()
    const entries = new Map(snapshot.entries)
    let changed = false
    for (const [ticker, entry] of entries) {
      if (entry.tick && !entry.tick.isStale && now - entry.receivedAt >= PRICE_STALE_MS) {
        entries.set(ticker, { ...entry, tick: { ...entry.tick, isStale: true } })
        changed = true
      }
    }
    if (changed) publish({ entries })
    scheduleFreshness()
  }

  function readTicks(data: string) {
    let payload: { type?: string; ticks?: RawTick[] } | null
    try {
      payload = JSON.parse(data)
    } catch {
      return
    }
    if (payload?.type !== 'TICK' || !Array.isArray(payload.ticks)) return

    const now = Date.now()
    const entries = new Map(snapshot.entries)
    for (const raw of payload.ticks) {
      if (!raw || typeof raw.ticker !== 'string' || !raw.ticker) continue
      const previous = entries.get(raw.ticker)
      if (raw.state === 'BUFFERING') {
        const tick = previous?.tick
        const updated = tick ? {
          ...tick, state: raw.state, delayed: raw.delayed, delayMs: raw.delayMs,
          snapshotAgeMs: null, isStale: true,
        } : null
        entries.set(raw.ticker, { tick: updated, receivedAt: previous?.receivedAt ?? 0, buffering: true })
        continue
      }
      const price = raw.price
      if ((raw.state !== 'LIVE' && raw.state !== 'DELAYED') || typeof price !== 'number' || !Number.isFinite(price)) continue
      const resume = typeof raw.estimatedResume === 'number' ? new Date(raw.estimatedResume) : null
      entries.set(raw.ticker, {
        receivedAt: now,
        buffering: false,
        tick: {
          ticker: raw.ticker, lastPrice: price, bid: price * 0.999, ask: price * 1.001,
          spread: price * 0.002, change24h: raw.changePercent ?? previous?.tick?.change24h ?? 0,
          isHalted: raw.isHalted ?? false, haltReason: raw.haltReason ?? null,
          estimatedResume: resume && Number.isFinite(resume.getTime())
            ? resume.toISOString()
            : (raw.isHalted ? previous?.tick?.estimatedResume ?? null : null),
          timestamp: raw.timestamp ?? now, state: raw.state, delayed: raw.delayed,
          delayMs: raw.delayMs, snapshotAgeMs: raw.snapshotAgeMs ?? null, isStale: false,
        },
      })
    }
    publish({ entries })
    scheduleFreshness()
  }

  function clearAuthorization() {
    scope = undefined
    clearTimeout(freshnessTimer)
    publish({ entries: initialSnapshot.entries })
  }

  function stopStream() {
    stream?.abort()
    stream = null
    expiresAt = 0
    clearTimeout(watchdog)
    clearTimeout(refreshTimer)
    clearTimeout(expiryTimer)
  }

  function stopPending() {
    tokenRequest?.abort()
    tokenRequest = null
    clearTimeout(retryTimer)
    retryTimer = undefined
  }

  function fail(error?: unknown) {
    if (!stream) {
      const connectionError = navigator.onLine === false ? null : new Error('Cotações temporariamente indisponíveis.')
      publish({ connectionState: 'error', isOffline: true, error: connectionError })
    }
    if (retryTimer || tokenRequest || denied || !listeners.size || navigator.onLine === false) return
    const backoff = Math.min(RETRY_MAX_MS, 1000 * 2 ** Math.min(failures++, 5) * (1 + Math.random() / 2))
    const retryAfter = error instanceof MarketStreamHttpError ? error.retryAfterMs : 0
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      void connect()
    }, Math.max(backoff, retryAfter))
  }

  function denyAccess() {
    denied = true
    stopPending()
    stopStream()
    clearAuthorization()
    publish({ connectionState: 'closed', isOffline: false, error: new Error('Acesso ao stream indisponível. Verifique sua sessão.') })
  }

  async function connect(checkAccessOnly = false) {
    if (tokenRequest || retryTimer || denied || !listeners.size || navigator.onLine === false) return
    if (!stream) publish({ connectionState: 'connecting' })
    const request = new AbortController()
    tokenRequest = request
    const requestTimeout = setTimeout(() => request.abort(), TOKEN_REQUEST_TIMEOUT_MS)

    try {
      const minted = await fetchMotorToken(request.signal)
      if (tokenRequest !== request) return
      tokenRequest = null
      if (request.signal.aborted || minted.expiresAt * 1000 <= Date.now()) {
        fail()
        return
      }

      const nextScope = JSON.stringify([minted.subject, minted.planType])
      if (checkAccessOnly && scope === nextScope && stream && expiresAt - Date.now() > TOKEN_REFRESH_LEAD_MS) return

      stopStream()
      if (scope !== nextScope) clearAuthorization()
      scope = nextScope

      const attempt = new AbortController()
      stream = attempt
      expiresAt = minted.expiresAt * 1000
      const expiresInMs = expiresAt - Date.now()
      refreshTimer = setTimeout(() => void connect(), Math.max(5_000, expiresInMs - TOKEN_REFRESH_LEAD_MS))
      expiryTimer = setTimeout(() => {
        if (stream !== attempt) return
        stopStream()
        fail()
      }, expiresInMs)

      function onActivity(healthy: boolean) {
        if (stream !== attempt) return
        if (healthy) {
          failures = 0
          refreshedAfterUnauthorized = false
        }
        armWatchdog()
      }

      function armWatchdog() {
        clearTimeout(watchdog)
        watchdog = setTimeout(() => {
          if (stream !== attempt) return
          stopStream()
          fail()
        }, TRANSPORT_SILENCE_MS)
      }

      armWatchdog()
      void readMarketStream(minted.token, attempt.signal, () => {
        if (stream === attempt) publish({ connectionState: 'open', isOffline: false, error: null })
      }, onActivity, (event) => {
        if (stream === attempt && Date.now() < expiresAt && (!event.event || event.event === 'message')) readTicks(event.data)
      }).then(() => onStreamEnd(attempt), (error: unknown) => onStreamEnd(attempt, error))
    } catch (error) {
      if (tokenRequest !== request) return
      tokenRequest = null
      if (error instanceof MarketStreamHttpError && (error.status === 401 || error.status === 403)) denyAccess()
      else fail(error)
    } finally {
      clearTimeout(requestTimeout)
    }
  }

  function onStreamEnd(attempt: AbortController, error?: unknown) {
    if (stream !== attempt) return
    stopStream()
    if (error instanceof MarketStreamHttpError && error.status === 403) {
      denyAccess()
      return
    }
    if (error instanceof MarketStreamHttpError && error.status === 401) {
      if (refreshedAfterUnauthorized) {
        denyAccess()
        return
      }
      refreshedAfterUnauthorized = true
      clearAuthorization()
      void connect()
      return
    }
    fail(error)
  }

  function onOffline() {
    stopPending()
    stopStream()
    if (!denied) fail()
  }

  function onOnline() {
    void connect(true)
  }

  function onVisible() {
    if (document.visibilityState !== 'visible') return
    markStalePrices()
    // Revalida o acesso ao voltar para a aba, inclusive após logout em outra aba.
    void connect(true)
  }

  function reconnect() {
    // Preserva o intervalo imposto pelo servidor em respostas 429.
    denied = false
    refreshedAfterUnauthorized = false
    if (navigator.onLine === false) return
    void connect()
  }

  function subscribe(listener: () => void) {
    listeners.add(listener)
    if (listeners.size === 1) {
      window.addEventListener('online', onOnline)
      window.addEventListener('offline', onOffline)
      document.addEventListener('visibilitychange', onVisible)
      if (navigator.onLine === false) fail()
      else void connect()
    }

    return () => {
      listeners.delete(listener)
      if (listeners.size) return
      window.removeEventListener('online', onOnline)
      window.removeEventListener('offline', onOffline)
      document.removeEventListener('visibilitychange', onVisible)
      stopPending()
      stopStream()
      clearTimeout(freshnessTimer)
      scope = undefined
      denied = false
      refreshedAfterUnauthorized = false
      failures = 0
      snapshot = initialSnapshot
    }
  }

  return { subscribe, reconnect, getSnapshot: () => snapshot, getServerSnapshot: () => initialSnapshot }
}
