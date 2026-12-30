import { describe, expect, it } from 'vitest'
import { injectRSCPayload } from './transform.js'

describe('injectRSCPayload', () => {
  it('strips the original closing tags and appends them once', async () => {
    const encoder = new TextEncoder()
    const decoder = new TextDecoder()
    const readable = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('<html><body>hello'))
        controller.enqueue(encoder.encode('</body></html>'))
        controller.close()
      },
    })

    const transformed = readable.pipeThrough(injectRSCPayload({}))
    const chunks: Uint8Array[] = []
    const reader = transformed.getReader()

    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
    }

    const result = decoder.decode(Buffer.concat(chunks))
    expect(result).toBe('<html><body>hello</body></html>')
    expect(result.match(/<\/body><\/html>/g)).toHaveLength(1)
  })

  it('injects head html first, then the import map and shared module preloads', async () => {
    const encoder = new TextEncoder()
    const readable = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode('<html><head></head><body>hello</body></html>'),
        )
        controller.close()
      },
    })

    const transformed = readable.pipeThrough(
      injectRSCPayload({
        importMapJson: '{"imports":{"react":"/react.js"}}',
        modulePreloadUrls: ['/react.js', '/react.js', '/react-dom.js?v=1&x=2'],
        headHtml: '<script>guard()</script>',
      }),
    )
    const result = await new Response(transformed).text()

    expect(result).toMatchInlineSnapshot(
      `"<html><head><script>guard()</script><script type=\"importmap\">{\"imports\":{\"react\":\"/react.js\"}}</script><link rel=\"modulepreload\" href=\"/react.js\"><link rel=\"modulepreload\" href=\"/react-dom.js?v=1&amp;x=2\"></head><body>hello</body></html>"`,
    )
  })

  it('injects modulepreload links without importMapJson', async () => {
    const encoder = new TextEncoder()
    const readable = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode('<html><head></head><body>hello</body></html>'),
        )
        controller.close()
      },
    })

    const transformed = readable.pipeThrough(
      injectRSCPayload({
        modulePreloadUrls: ['/react.js', '/react-dom.js'],
      }),
    )
    const result = await new Response(transformed).text()

    expect(result).toContain('<link rel="modulepreload" href="/react.js">')
    expect(result).toContain('<link rel="modulepreload" href="/react-dom.js">')
    expect(result).not.toContain('importmap')
  })

  it('does not throw when the consumer cancels while a flush is scheduled', async () => {
    const transform = injectRSCPayload({
      rscStream: new ReadableStream({ start() {} }),
    })
    const reader = transform.readable.getReader()
    void reader.read().catch(() => {})
    const writer = transform.writable.getWriter()
    // The chunk is buffered and its flush is scheduled for the next tick.
    await writer.write(new TextEncoder().encode('<html><body>'))
    await reader.cancel()
    await new Promise((resolve) => setTimeout(resolve, 10))
  })

  it('keeps the injected flight script wrapper valid', async () => {
    const encoder = new TextEncoder()
    const decoder = new TextDecoder()
    const html = '<html><body>hello</body></html>'
    const rscStream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('"flight"'))
        controller.close()
      },
    })

    const readable = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(html))
        controller.close()
      },
    })

    const transformed = readable.pipeThrough(injectRSCPayload({ rscStream }))
    const chunks: Uint8Array[] = []
    const reader = transformed.getReader()

    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
    }

    const result = decoder.decode(Buffer.concat(chunks))
    expect(result).toContain(
      '<script>(self.__FLIGHT_DATA||=[]).push("\\"flight\\"")</script>',
    )
    expect(result).not.toContain('</\\script>')
  })
})

it('injects head html into a head with attributes, never into <header>', async () => {
  const readable = new ReadableStream({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode('<html><body><header>x</header></body></html>'),
      )
      controller.close()
    },
  })
  const withAttributes = new Response('<html><head data-theme="light"><title>t</title></head><body>x</body></html>')
    .body!.pipeThrough(injectRSCPayload({ headHtml: '<script>guard()</script>' }))
  const noHead = readable.pipeThrough(injectRSCPayload({ headHtml: '<script>guard()</script>' }))
  expect([await new Response(withAttributes).text(), await new Response(noHead).text()]).toMatchInlineSnapshot(`
    [
      "<html><head data-theme="light"><script>guard()</script><title>t</title></head><body>x</body></html>",
      "<html><body><header>x</header></body></html>",
    ]
  `)
})
