// Tests for renderReact internals (headers, status, concurrency).
// Isolated in its own file with a hoisted vi.mock for #rsc-runtime so
// the runtime shim is mocked before Spiceflow imports it at module scope.
import { test, expect, vi } from 'vitest'

let lastPayload: any
let serverAction: Function | undefined
let formAction: Function | undefined
let renderSsr: ((flight: Response, request: Request) => Promise<Response>) | null = null

vi.mock('#handle-ssr', () => ({
  get renderSsr() {
    return renderSsr
  },
}))

vi.mock('#rsc-runtime', () => ({
  __spiceflowVitestMode: false,
  renderToReadableStream(value: any) {
    lastPayload = value
    return new ReadableStream({
      start(controller) {
        controller.close()
      },
    })
  },
  createTemporaryReferenceSet: () => ({}),
  decodeReply: async () => null,
  decodeAction: async () => formAction ?? (() => null),
  decodeFormState: async () => undefined,
  loadServerAction: async () => serverAction,
}))

import { getActionRequest } from './action-context.ts'
import { Spiceflow } from './spiceflow.tsx'
import { redirect } from './react/errors.tsx'
import { json, ValidationError } from './error.ts'
import { createTestTracer } from './testing.ts'

function makeContext() {
  return {
    request: undefined,
    state: {},
    query: {},
    params: {},
    path: '/',
    response: new Response(null),
  }
}

test('renderReact passes layout params to layouts instead of page params', async () => {
  let pageProps: any
  let layoutProps: any

  const app = new Spiceflow()
  const Page = (props: any) => {
    pageProps = props
    return null
  }
  const Layout = (props: any) => {
    layoutProps = props
    return null
  }

  await (app as any).renderReact({
    request: new Request('http://localhost/layouts/parent/pages/child', {
      method: 'GET',
    }),
    context: makeContext(),
    reactRoutes: [
      {
        app,
        params: { pageId: 'child' },
        route: {
          id: 'page',
          kind: 'page',
          handler: Page,
        },
      },
      {
        app,
        params: { layoutId: 'parent' },
        route: {
          id: 'layout',
          kind: 'layout',
          handler: Layout,
        },
      },
    ],
  })

  expect(lastPayload.root.page).toBeNull()
  expect(lastPayload.root.layouts[0]?.element).toBeNull()
  expect(pageProps.params).toEqual({ pageId: 'child' })
  expect(layoutProps.params).toEqual({
    layoutId: 'parent',
  })
  expect(pageProps.response).toHaveProperty('headers')
  expect(pageProps.response).toHaveProperty('status', 200)
  expect(layoutProps.response).toHaveProperty('headers')
  expect(layoutProps.response).toHaveProperty('status', 200)
  expect(layoutProps.response).not.toBe(pageProps.response)
})

test('renderReact merges page response headers into the flight response', async () => {
  const app = new Spiceflow()
  const response = await (app as any).renderReact({
    request: new Request('http://localhost/headers', { method: 'GET' }),
    context: makeContext(),
    reactRoutes: [
      {
        app,
        params: {},
        route: {
          id: 'page',
          kind: 'page',
          handler: ({ response }: any) => {
            response.headers.set('cache-control', 'private, max-age=60')
            response.headers.append('set-cookie', 'a=1; Path=/')
            response.headers.append('set-cookie', 'b=2; Path=/')
            return null
          },
        },
      },
    ],
  })

  expect(response.headers.get('cache-control')).toBe('private, max-age=60')
  const getSetCookie = (
    response.headers as Headers & { getSetCookie?: () => string[] }
  ).getSetCookie
  expect(getSetCookie?.call(response.headers)).toEqual([
    'a=1; Path=/',
    'b=2; Path=/',
  ])
})

test('renderReact merges layout and page headers in route order', async () => {
  const app = new Spiceflow()
  const response = await (app as any).renderReact({
    request: new Request('http://localhost/headers', { method: 'GET' }),
    context: makeContext(),
    reactRoutes: [
      {
        app,
        params: { layoutId: 'outer' },
        route: {
          id: 'layout',
          kind: 'layout',
          handler: ({ children, response }: any) => {
            response.headers.set('cache-control', 'layout')
            response.headers.append('set-cookie', 'layout=1; Path=/')
            return children
          },
        },
      },
      {
        app,
        params: {},
        route: {
          id: 'page',
          kind: 'page',
          handler: ({ response }: any) => {
            response.headers.set('cache-control', 'page')
            response.headers.append('set-cookie', 'page=1; Path=/')
            return null
          },
        },
      },
    ],
  })

  expect(response.headers.get('cache-control')).toBe('page')
  const getSetCookie = (
    response.headers as Headers & { getSetCookie?: () => string[] }
  ).getSetCookie
  expect(getSetCookie?.call(response.headers)).toEqual([
    'layout=1; Path=/',
    'page=1; Path=/',
  ])
})

test('renderReact uses page response.status over layout response.status', async () => {
  const app = new Spiceflow()
  const response = await (app as any).renderReact({
    request: new Request('http://localhost/status-precedence', {
      method: 'GET',
    }),
    context: makeContext(),
    reactRoutes: [
      {
        app,
        params: {},
        route: {
          id: 'layout',
          kind: 'layout',
          handler: ({ children, response }: any) => {
            response.status = 418
            return children
          },
        },
      },
      {
        app,
        params: {},
        route: {
          id: 'page',
          kind: 'page',
          handler: ({ response }: any) => {
            response.status = 202
            return null
          },
        },
      },
    ],
  })

  expect(response.status).toBe(202)
})

test('renderReact falls back to nearest layout response.status when page does not set status', async () => {
  const app = new Spiceflow()
  const response = await (app as any).renderReact({
    request: new Request('http://localhost/layout-status', { method: 'GET' }),
    context: makeContext(),
    reactRoutes: [
      {
        app,
        params: {},
        route: {
          id: 'outer-layout',
          kind: 'layout',
          handler: ({ children, response }: any) => {
            response.status = 451
            return children
          },
        },
      },
      {
        app,
        params: {},
        route: {
          id: 'inner-layout',
          kind: 'layout',
          handler: ({ children, response }: any) => {
            response.status = 429
            return children
          },
        },
      },
      {
        app,
        params: {},
        route: {
          id: 'page',
          kind: 'page',
          handler: () => null,
        },
      },
    ],
  })

  // Nearest layout wins (last matched layout in render order)
  expect(response.status).toBe(429)
})

test('renderReact starts layouts and page concurrently', async () => {
  const app = new Spiceflow()
  const events: string[] = []

  const createDeferred = () => {
    let resolve!: () => void
    const promise = new Promise<void>((r) => {
      resolve = r
    })
    return { promise, resolve }
  }

  const layoutDeferred = createDeferred()
  const pageDeferred = createDeferred()

  const renderPromise = (app as any).renderReact({
    request: new Request('http://localhost/concurrent', { method: 'GET' }),
    context: makeContext(),
    reactRoutes: [
      {
        app,
        params: { layoutId: 'outer' },
        route: {
          id: 'layout',
          kind: 'layout',
          handler: async ({ children }: any) => {
            events.push('layout:start')
            await layoutDeferred.promise
            events.push('layout:end')
            return children
          },
        },
      },
      {
        app,
        params: {},
        route: {
          id: 'page',
          kind: 'page',
          handler: async () => {
            events.push('page:start')
            await pageDeferred.promise
            events.push('page:end')
            throw new Response(null, { status: 204 })
          },
        },
      },
    ],
  })

  await vi.waitFor(() => {
    expect(events).toEqual(['layout:start', 'page:start'])
  })

  layoutDeferred.resolve()
  await Promise.resolve()
  expect(events).toEqual(['layout:start', 'page:start', 'layout:end'])

  pageDeferred.resolve()
  const response = await renderPromise
  expect(events).toEqual([
    'layout:start',
    'page:start',
    'layout:end',
    'page:end',
  ])
  expect(response).toBeInstanceOf(Response)
  expect(response.status).toMatchInlineSnapshot(`200`)
})

test('renderReact uses loader response.status when page and layout do not set status', async () => {
  const app = new Spiceflow()
  const response = await (app as any).renderReact({
    request: new Request('http://localhost/loader-status', { method: 'GET' }),
    context: makeContext(),
    reactRoutes: [
      {
        app,
        params: {},
        route: {
          id: 'loader',
          kind: 'loader',
          handler: ({ response }: any) => {
            response.status = 404
            return { notFound: true }
          },
        },
      },
      {
        app,
        params: {},
        route: {
          id: 'page',
          kind: 'page',
          handler: () => null,
        },
      },
    ],
  })
  expect(response.status).toBe(404)
})

test('renderReact page response.status takes precedence over loader response.status', async () => {
  const app = new Spiceflow()
  const response = await (app as any).renderReact({
    request: new Request('http://localhost/loader-vs-page', { method: 'GET' }),
    context: makeContext(),
    reactRoutes: [
      {
        app,
        params: {},
        route: {
          id: 'loader',
          kind: 'loader',
          handler: ({ response }: any) => {
            response.status = 404
            return {}
          },
        },
      },
      {
        app,
        params: {},
        route: {
          id: 'page',
          kind: 'page',
          handler: ({ response }: any) => {
            response.status = 202
            return null
          },
        },
      },
    ],
  })
  expect(response.status).toBe(202)
})

test('wildcard layouts on parent and mounted child get unique flight ids', async () => {
  // Regression: route ids are generated per-app, so a parent .layout('/*')
  // and a mounted child's .layout('/*') both got id "layout-get--*". The
  // client's resolveLayoutElement finds layouts by id, so the duplicate id
  // made the child layout resolve to itself -> infinite recursion during SSR.
  const child = new Spiceflow()
    .layout('/*', ({ children }: any) => children)
    .page('/docs', () => null)
  const app = new Spiceflow()
    .layout('/*', ({ children }: any) => children)
    .page('/login', () => null)
    .use(child)

  const res = await app.handle(
    new Request('http://localhost/docs', {
      method: 'GET',
      headers: { accept: 'text/html' },
    }),
  )
  expect(res.status).toBe(200)

  const layouts = lastPayload.root.layouts as { id: string }[]
  // Parent wildcard layout must come first (outermost), child second.
  expect(layouts).toHaveLength(2)
  const ids = layouts.map((l) => l.id)
  expect(new Set(ids).size).toBe(ids.length)

  // The parent app's own pages must also render with a single layout entry
  // per registered layout and unique ids.
  const loginRes = await app.handle(
    new Request('http://localhost/login', {
      method: 'GET',
      headers: { accept: 'text/html' },
    }),
  )
  expect(loginRes.status).toBe(200)
  const loginIds = (lastPayload.root.layouts as { id: string }[]).map(
    (l) => l.id,
  )
  expect(new Set(loginIds).size).toBe(loginIds.length)
})

test('renderReact does not execute loader-only route sets', async () => {
  const app = new Spiceflow()
  let ranLoader = false

  const response = await (app as any).renderReact({
    request: new Request('http://localhost/loader-only', {
      method: 'GET',
      headers: { accept: 'text/html' },
    }),
    context: makeContext(),
    reactRoutes: [
      {
        app,
        params: {},
        route: {
          id: 'loader',
          kind: 'loader',
          handler: () => {
            ranLoader = true
            return { ok: true }
          },
        },
      },
    ],
  })

  expect(response.status).toBe(404)
  expect(await response.text()).toBe('Not Found')
  expect(ranLoader).toBe(false)
})

test('server action errors are recorded on the action span, except Responses and ValidationError', async () => {
  const tracer = createTestTracer()
  const app = new Spiceflow({ tracer })
    .page('/', async () => null)
    .onError(() => {})
  const actionSpans = async (request: Request) => {
    tracer.clear()
    await app.handle(request)
    return tracer.spans
      .filter((span) => span.name.startsWith('action'))
      .map((span) => `${span.name}: ${span.status?.message ?? 'not recorded'}`)
  }
  const callServer = (action: Function) => {
    serverAction = action
    return actionSpans(
      new Request('http://localhost/?__rsc=id', { method: 'POST', body: '[]' }),
    )
  }

  expect([
    ...(await callServer(async function failingAction() {
      throw new Error('boom')
    })),
    // upstream failures keep their 4xx status, they are still errors
    ...(await callServer(async function upstreamAction() {
      throw Object.assign(new Error('Invalid API key'), { statusCode: 401 })
    })),
    ...(await callServer(async function invalidAction() {
      throw new ValidationError('name is required')
    })),
    ...(await callServer(async function messageAction() {
      throw json({ message: 'Name taken' }, { status: 400 })
    })),
    ...(await callServer(async function redirectAction() {
      throw redirect('/done')
    })),
  ]).toMatchInlineSnapshot(`
    [
      "action - failingAction: boom",
      "action - upstreamAction: Invalid API key",
      "action - invalidAction: not recorded",
      "action - messageAction: not recorded",
      "action - redirectAction: not recorded",
    ]
  `)

  // form submissions without JS: decodeAction binds the form data to an
  // action that can already have bound args
  async function save() {
    throw new Error('form boom')
  }
  formAction = save.bind(null).bind(null)
  expect(
    await actionSpans(
      new Request('http://localhost/', { method: 'POST', body: new FormData() }),
    ),
  ).toMatchInlineSnapshot(`
    [
      "action - save: form boom",
    ]
  `)
  formAction = undefined
})

test('pages, layouts, loaders and actions see the document URL, middleware sees __rsc', async () => {
  const seen: Record<string, unknown> = {}
  const record = (name: string) => ({ request, query }: any) => {
    seen[name] = [request.url, request.parsedUrl.search, JSON.stringify(query)]
    return {}
  }
  const app = new Spiceflow()
    .use(async ({ request }, next) => {
      const before = request.url
      const response = await next()
      // cache middlewares build their key from the URL: it must not change after next()
      expect(request.url).toBe(before)
      seen.middleware = before
      return response
    })
    .loader('/*', record('loader'))
    .layout('/*', record('layout'))
    .page('/consent', record('page'))
  serverAction = async () => {
    seen.action = getActionRequest().url
  }

  // sig has characters that must survive, repeated keys must keep their order
  const search = 'p=b&p=a&sig=x%2By%3D'
  await app.handle(new Request(`http://localhost/consent.rsc?${search}&__rsc=`))
  const navigation = { ...seen }
  await app.handle(
    new Request(`http://localhost/consent?${search}&__rsc=id`, { method: 'POST', body: '[]' }),
  )

  expect({ navigation, action: seen }).toMatchInlineSnapshot(`
    {
      "action": {
        "action": "http://localhost/consent?p=b&p=a&sig=x%2By%3D",
        "layout": [
          "http://localhost/consent?p=b&p=a&sig=x%2By%3D",
          "?p=b&p=a&sig=x%2By%3D",
          "{"p":["b","a"],"sig":"x+y="}",
        ],
        "loader": [
          "http://localhost/consent?p=b&p=a&sig=x%2By%3D",
          "?p=b&p=a&sig=x%2By%3D",
          "{"p":["b","a"],"sig":"x+y="}",
        ],
        "middleware": "http://localhost/consent?p=b&p=a&sig=x%2By%3D&__rsc=id",
        "page": [
          "http://localhost/consent?p=b&p=a&sig=x%2By%3D",
          "?p=b&p=a&sig=x%2By%3D",
          "{"p":["b","a"],"sig":"x+y="}",
        ],
      },
      "navigation": {
        "layout": [
          "http://localhost/consent?p=b&p=a&sig=x%2By%3D",
          "?p=b&p=a&sig=x%2By%3D",
          "{"p":["b","a"],"sig":"x+y="}",
        ],
        "loader": [
          "http://localhost/consent?p=b&p=a&sig=x%2By%3D",
          "?p=b&p=a&sig=x%2By%3D",
          "{"p":["b","a"],"sig":"x+y="}",
        ],
        "middleware": "http://localhost/consent?p=b&p=a&sig=x%2By%3D&__rsc=",
        "page": [
          "http://localhost/consent?p=b&p=a&sig=x%2By%3D",
          "?p=b&p=a&sig=x%2By%3D",
          "{"p":["b","a"],"sig":"x+y="}",
        ],
      },
    }
  `)
})

test('SSR failure after a client disconnect is a 499, not an app error', async () => {
  const run = async ({ disconnect }: { disconnect: boolean }) => {
    const client = new AbortController()
    renderSsr = async () => {
      if (disconnect) client.abort()
      // React wraps the abort in a generic error in production builds.
      throw new Error('An error occurred in the Server Components render.')
    }
    const errors: string[] = []
    const tracer = createTestTracer()
    const res = await new Spiceflow({ tracer })
      .onError(({ error }) => {
        errors.push(error.message)
        return new Response('failed', { status: 500 })
      })
      .page('/page', () => 'ok')
      .handle(new Request('http://localhost/page', { signal: client.signal }))
    renderSsr = null
    const span = tracer.spans.find((x) => x.name === 'ssr.render')
    return { status: res.status, onError: errors.length, spanStatus: span?.status?.code }
  }

  expect(await run({ disconnect: true })).toEqual({ status: 499, onError: 0, spanStatus: undefined })
  expect(await run({ disconnect: false })).toEqual({ status: 500, onError: 1, spanStatus: 2 })
})
