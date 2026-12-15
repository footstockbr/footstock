interface TelemetryRequest {
  url?: string
  data?: unknown
  query_string?: unknown
  cookies?: unknown
  headers?: Record<string, string>
}

export function isMarketStreamRequest(url: string | undefined): boolean {
  const path = url?.split(/[?#]/, 1)[0]
  return path?.endsWith('/stream/market') === true || path?.endsWith('/api/v1/motor/token') === true
}

export function redactMarketStreamRequest(request: TelemetryRequest | undefined): void {
  if (!request?.url || !isMarketStreamRequest(request.url)) return
  request.url = request.url.split(/[?#]/, 1)[0]
  delete request.query_string
  delete request.data
  delete request.cookies
  if (request.headers) {
    for (const header of Object.keys(request.headers)) {
      if (/^(authorization|cookie|set-cookie)$/i.test(header)) delete request.headers[header]
    }
  }
}
