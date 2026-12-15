import { redactMarketStreamRequest } from '@/lib/monitoring/market-stream-redaction'

test.each(['/stream/market', '/api/v1/motor/token'])('remove credenciais de telemetria em %s', (path) => {
  const request = {
    url: `https://footstock.example${path}?token=fixture`,
    data: { token: 'fixture' },
    query_string: { token: 'fixture' },
    cookies: { session: 'fixture' },
    headers: { Authorization: 'Bearer fixture', COOKIE: 'session=fixture', 'X-Request-Id': '123' },
  }
  redactMarketStreamRequest(request)
  expect(request).toEqual({
    url: `https://footstock.example${path}`,
    headers: { 'X-Request-Id': '123' },
  })
})
