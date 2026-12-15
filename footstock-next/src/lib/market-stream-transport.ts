import { createParser, type EventSourceMessage } from 'eventsource-parser'
import { MarketStreamHttpError } from './motor-token-client'

const STREAM_URL = process.env.NEXT_PUBLIC_STREAM_URL ?? 'https://stream.footstock.com.br'

export async function readMarketStream(
  token: string,
  signal: AbortSignal,
  onOpen: () => void,
  onActivity: (healthy: boolean) => void,
  onEvent: (event: EventSourceMessage) => void,
): Promise<void> {
  const response = await fetch(`${STREAM_URL.replace(/\/$/, '')}/stream/market`, {
    headers: { Accept: 'text/event-stream', Authorization: `Bearer ${token}` },
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
    signal,
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new MarketStreamHttpError(response)
  }
  if (response.headers.get('content-type')?.split(';')[0].trim() !== 'text/event-stream' || !response.body) {
    await response.body?.cancel()
    throw new Error('Resposta inválida do serviço de cotações.')
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const parser = createParser({
    maxBufferSize: 1_048_576,
    onComment(comment) {
      onActivity(comment === 'heartbeat')
    },
    onEvent(event) {
      onActivity(!event.event || event.event === 'message')
      onEvent(event)
    },
    onError(error) {
      if (error.type === 'max-buffer-size-exceeded') throw error
    },
  })

  try {
    onOpen()
    while (!signal.aborted) {
      const { done, value } = await reader.read()
      if (done) break
      parser.feed(decoder.decode(value, { stream: true }))
    }
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}
