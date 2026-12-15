/** @jest-environment jsdom */
import { ReadableStream } from 'node:stream/web'
import { TextDecoder, TextEncoder } from 'node:util'
import { act, renderHook, waitFor } from '@testing-library/react'
import { MarketStreamProvider } from '@/contexts/market-stream-context'
import { useAllMarketTicks } from '@/hooks/useAllMarketTicks'
import { useMarketTick } from '@/hooks/useMarketTick'

const originalFetch = global.fetch
const originalDecoder = global.TextDecoder
const encoder = new TextEncoder()

function fakeStream(signal: AbortSignal) {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({ start(c) { controller = c } })
  signal.addEventListener('abort', () => controller.error(new Error('aborted')), { once: true })
  return {
    signal,
    response: { ok: true, headers: { get: (): string => 'text/event-stream' }, body },
    push(data: string) { controller.enqueue(encoder.encode(data)) },
    pushBytes(bytes: Uint8Array) { controller.enqueue(bytes) },
    end() { controller.close() },
  }
}

function tick(ticker: string, price: number | null, state = 'LIVE', extra: object = {}) {
  return {
    ticker, price, state, timestamp: Date.now() - 3_600_000,
    changePercent: 1.5, delayed: state !== 'LIVE', delayMs: state === 'LIVE' ? 0 : 3_600_000,
    snapshotAgeMs: state === 'LIVE' ? 0 : 3_600_000, ...extra,
  }
}

function frame(...ticks: ReturnType<typeof tick>[]) {
  return `data: ${JSON.stringify({ type: 'TICK', ticks })}\n\n`
}

describe('stream de mercado compartilhado', () => {
  let streams: ReturnType<typeof fakeStream>[]
  let fetchMock: jest.Mock
  let failures: number[]
  let bridgeStatus: number
  let planType: string
  let subject: string

  beforeEach(() => {
    global.TextDecoder = TextDecoder as typeof global.TextDecoder
    streams = []
    failures = []
    bridgeStatus = 200
    subject = 'user-1'
    planType = 'LENDA'
    fetchMock = jest.fn(async (input: string, options: RequestInit) => {
      if (input === '/api/v1/motor/token') {
        return {
          ok: bridgeStatus === 200,
          status: bridgeStatus,
          headers: { get: (): null => null },
          json: async () => ({
            token: 'bridge-token', expiresAt: Math.floor(Date.now() / 1000) + 300, subject, planType,
          }),
        }
      }
      const failure = failures.shift()
      if (failure) return { ok: false, status: failure, headers: { get: (): string | null => failure === 429 ? '15' : null } }
      const stream = fakeStream(options.signal!)
      streams.push(stream)
      return stream.response
    })
    global.fetch = fetchMock
  })

  afterEach(() => {
    jest.useRealTimers()
    global.fetch = originalFetch
    global.TextDecoder = originalDecoder
  })

  test('lista, detalhe e ordem usam uma requisição Bearer e liberam a conexão ao desmontar', async () => {
    const { result, rerender, unmount } = renderHook(({ ticker }) => ({
      list: useAllMarketTicks(),
      detail: useMarketTick(ticker),
      order: useMarketTick(ticker),
    }), { wrapper: MarketStreamProvider, initialProps: { ticker: 'PETR4' } })

    await waitFor(() => expect(result.current.list.connectionState).toBe('open'))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(fetchMock).toHaveBeenLastCalledWith(expect.stringMatching(/\/stream\/market$/), expect.objectContaining({
      headers: { Authorization: 'Bearer bridge-token', Accept: 'text/event-stream' },
      credentials: 'omit',
    }))
    const [stream] = streams
    await act(async () => stream.push(frame(tick('PETR4', 29), tick('FLA3', 30))))
    expect(result.current.order.tick?.lastPrice).toBe(29)
    expect(result.current.list.ticks.PETR4.lastPrice).toBe(29)
    rerender({ ticker: 'FLA3' })
    expect(result.current.detail.tick?.lastPrice).toBe(30)
    expect(streams).toHaveLength(1)
    unmount()
    expect(stream.signal.aborted).toBe(true)
  })

  test('remonta em Strict Mode sem manter tentativa anterior', async () => {
    const { result } = renderHook(() => useMarketTick('PETR4'), {
      wrapper: MarketStreamProvider, reactStrictMode: true,
    })
    await waitFor(() => expect(result.current.connectionState).toBe('open'))
    expect(streams).toHaveLength(1)
  })

  test('interpreta UTF-8 e frames fragmentados, preservando preço permitido em BUFFERING', async () => {
    const { result } = renderHook(() => useMarketTick('PETR4'), { wrapper: MarketStreamProvider })
    await waitFor(() => expect(streams).toHaveLength(1))
    const stream = streams[0]
    const message = 'event: progress\r\ndata: {}\r\n\r\n' + frame(tick('PETR4', 28, 'DELAYED', { haltReason: 'Proteção' }))
    const chunk = encoder.encode(message)
    const splitAt = chunk.indexOf(195) + 1
    await act(async () => {
      stream.pushBytes(chunk.slice(0, splitAt))
      stream.pushBytes(chunk.slice(splitAt))
    })
    expect(result.current.tick).toMatchObject({
      lastPrice: 28, state: 'DELAYED', isStale: false, haltReason: 'Proteção',
    })
    await act(async () => stream.push(frame(tick('PETR4', null, 'BUFFERING'))))
    expect(result.current.isBuffering).toBe(true)
    expect(result.current.tick).toMatchObject({ lastPrice: 28, state: 'BUFFERING', isStale: true })
  })

  test('heartbeat mantém conexão, e só novos ticks do ticker renovam a cotação', async () => {
    jest.useFakeTimers()
    const { result } = renderHook(() => useMarketTick('PETR4'), { wrapper: MarketStreamProvider })
    await act(async () => {})
    const stream = streams[0]
    await act(async () => stream.push(frame(tick('PETR4', 29))))
    await act(async () => jest.advanceTimersByTimeAsync(15_000))
    expect(result.current.tick?.isStale).toBe(false)
    await act(async () => stream.push(': heartbeat\n\n' + frame(tick('FLA3', 31))))
    await act(async () => jest.advanceTimersByTimeAsync(30_000))
    expect(result.current.connectionState).toBe('open')
    expect(result.current.tick).toMatchObject({ lastPrice: 29, isStale: true })
    await act(async () => stream.push(frame(tick('PETR4', 30))))
    expect(result.current.tick).toMatchObject({ lastPrice: 30, isStale: false })
  })

  test('silêncio total inicia reconexão com uma nova credencial', async () => {
    jest.useFakeTimers()
    const { result } = renderHook(() => useMarketTick('PETR4'), { wrapper: MarketStreamProvider })
    await act(async () => jest.advanceTimersByTimeAsync(45_000))
    expect(result.current.isOffline).toBe(true)
    expect(streams[0].signal.aborted).toBe(true)
    await act(async () => jest.advanceTimersByTimeAsync(1_500))
    expect(streams).toHaveLength(2)
    expect(result.current.connectionState).toBe('open')
  })

  test('rede offline e online recuperam a cotação sem apagar o último valor', async () => {
    const online = jest.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(true)
    const { result } = renderHook(() => useMarketTick('PETR4'), { wrapper: MarketStreamProvider })
    try {
      await waitFor(() => expect(streams).toHaveLength(1))
      await act(async () => streams[0].push(frame(tick('PETR4', 29))))
      online.mockReturnValue(false)
      act(() => window.dispatchEvent(new Event('offline')))
      expect(result.current.isOffline).toBe(true)
      expect(result.current.tick?.lastPrice).toBe(29)
      online.mockReturnValue(true)
      await act(async () => window.dispatchEvent(new Event('online')))
      expect(result.current.connectionState).toBe('open')
      expect(streams).toHaveLength(2)
    } finally {
      online.mockRestore()
    }
  })

  test('renovação limpa snapshots ao mudar de conta ou plano', async () => {
    jest.useFakeTimers()
    const { result } = renderHook(() => useMarketTick('PETR4'), { wrapper: MarketStreamProvider })
    await act(async () => {})
    const before = streams[0]
    await act(async () => before.push(frame(tick('PETR4', 29))))
    subject = 'user-2'
    planType = 'JOGADOR'
    await act(async () => document.dispatchEvent(new Event('visibilitychange')))
    expect(before.signal.aborted).toBe(true)
    expect(result.current.tick).toBeNull()
    expect(streams).toHaveLength(2)
  })

  test('erro transitório no bridge conserva o stream válido na renovação', async () => {
    jest.useFakeTimers()
    const { result } = renderHook(() => useMarketTick('PETR4'), { wrapper: MarketStreamProvider })
    await act(async () => {})
    bridgeStatus = 503
    await act(async () => document.dispatchEvent(new Event('visibilitychange')))
    expect(result.current.connectionState).toBe('open')
    expect(streams[0].signal.aborted).toBe(false)
    bridgeStatus = 200
    await act(async () => jest.advanceTimersByTimeAsync(1_500))
    expect(streams).toHaveLength(2)
    expect(streams[0].signal.aborted).toBe(true)
  })

  test('voltar para a aba com acesso inalterado conserva o stream aberto', async () => {
    renderHook(() => useMarketTick('PETR4'), { wrapper: MarketStreamProvider })
    await waitFor(() => expect(streams).toHaveLength(1))
    await act(async () => document.dispatchEvent(new Event('visibilitychange')))
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(streams).toHaveLength(1)
    expect(streams[0].signal.aborted).toBe(false)
  })

  test('comentário inicial seguido de erro não zera o backoff', async () => {
    jest.useFakeTimers()
    renderHook(() => useMarketTick('PETR4'), { wrapper: MarketStreamProvider })
    await act(async () => {})
    for (let attempt = 0; attempt < 2; attempt++) {
      await act(async () => {
        streams[attempt].push(': connected\n\nevent: error\ndata: {}\n\n')
        streams[attempt].end()
      })
      await act(async () => jest.advanceTimersByTimeAsync(1_500))
      expect(streams).toHaveLength(2)
    }
    await act(async () => jest.advanceTimersByTimeAsync(1_500))
    expect(streams).toHaveLength(3)
  })

  test('dois 401 seguidos encerram as tentativas automáticas', async () => {
    jest.useFakeTimers()
    failures = [401, 401]
    const { result } = renderHook(() => useMarketTick('PETR4'), { wrapper: MarketStreamProvider })
    await act(async () => jest.advanceTimersByTimeAsync(90_000))
    expect(fetchMock).toHaveBeenCalledTimes(4)
    expect(result.current.connectionState).toBe('closed')
  })

  test('429 respeita Retry-After inclusive no botão de reconectar', async () => {
    jest.useFakeTimers()
    failures = [429]
    const { result } = renderHook(() => useMarketTick('PETR4'), { wrapper: MarketStreamProvider })
    await act(async () => {})
    act(() => result.current.reconnect())
    await act(async () => jest.advanceTimersByTimeAsync(14_999))
    expect(fetchMock).toHaveBeenCalledTimes(2)
    await act(async () => jest.advanceTimersByTimeAsync(1))
    expect(result.current.connectionState).toBe('open')
    expect(streams).toHaveLength(1)
  })

  test('logout verificado no bridge fecha SSE e limpa as cotações', async () => {
    const { result } = renderHook(() => useMarketTick('PETR4'), { wrapper: MarketStreamProvider })
    await waitFor(() => expect(streams).toHaveLength(1))
    await act(async () => streams[0].push(frame(tick('PETR4', 29))))
    bridgeStatus = 401
    await act(async () => document.dispatchEvent(new Event('visibilitychange')))
    expect(streams[0].signal.aborted).toBe(true)
    expect(result.current.connectionState).toBe('closed')
    expect(result.current.tick).toBeNull()
  })

  test('ciclo de quatro minutos renova e encerra a conexão anterior', async () => {
    jest.useFakeTimers()
    const { result } = renderHook(() => useMarketTick('PETR4'), { wrapper: MarketStreamProvider })
    await act(async () => {})
    const before = streams[0]
    for (let heartbeat = 0; heartbeat < 15; heartbeat++) {
      await act(async () => jest.advanceTimersByTimeAsync(15_000))
      await act(async () => before.push(': heartbeat\n\n'))
    }
    expect(streams).toHaveLength(1)
    await act(async () => jest.advanceTimersByTimeAsync(15_000))
    expect(streams).toHaveLength(2)
    expect(before.signal.aborted).toBe(true)
    expect(result.current.connectionState).toBe('open')
  })
})
