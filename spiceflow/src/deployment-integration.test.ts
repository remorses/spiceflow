// Deployment id is stamped on flight responses so the client can detect
// deploy skew and hard-reload. No cookie / 409 blocking.
//
// Mirrors render-react.test.ts: mock #rsc-runtime before importing Spiceflow
// so .page() can run outside a Vite RSC build.
import { test, expect, vi } from 'vitest'

vi.mock('#deployment-id', () => ({
  getDeploymentId: async () => 'deploy-123',
  getAssetsPrefix: async () => '/assets/',
}))

vi.mock('#rsc-runtime', () => ({
  __spiceflowVitestMode: false,
  renderToReadableStream() {
    return new ReadableStream({
      start(controller) {
        controller.close()
      },
    })
  },
  createTemporaryReferenceSet: () => ({}),
  decodeReply: async () => null,
  decodeAction: async () => () => null,
  decodeFormState: async () => undefined,
  loadServerAction: async () => undefined,
}))

import { Spiceflow } from './spiceflow.tsx'
import { DEPLOYMENT_ID_HEADER } from './react/deployment.js'

test('rsc page navigation includes deployment id header', async () => {
  const res = await new Spiceflow()
    .page('/page', () => 'ok')
    .handle(new Request('http://localhost/page.rsc?__rsc='))

  expect(res.status).not.toBe(409)
  expect(res.headers.get('content-type') || '').toContain('text/x-component')
  expect(res.headers.get(DEPLOYMENT_ID_HEADER)).toBe('deploy-123')
})

test('matching client deployment id still runs the page', async () => {
  const res = await new Spiceflow()
    .page('/page', () => 'ok')
    .handle(
      new Request('http://localhost/page.rsc?__rsc=', {
        headers: { [DEPLOYMENT_ID_HEADER]: 'deploy-123' },
      }),
    )

  expect(res.status).toBe(200)
  expect(res.headers.get(DEPLOYMENT_ID_HEADER)).toBe('deploy-123')
  expect(res.headers.get('content-type') || '').toContain('text/x-component')
})

test('mismatched client deployment id short-circuits before work', async () => {
  let ran = false
  const res = await new Spiceflow()
    .page('/page', () => {
      ran = true
      return 'should-not-run'
    })
    .handle(
      new Request('http://localhost/page.rsc?__rsc=', {
        headers: { [DEPLOYMENT_ID_HEADER]: 'deploy-old' },
      }),
    )

  expect(ran).toBe(false)
  expect(res.status).toBe(204)
  expect(res.headers.get(DEPLOYMENT_ID_HEADER)).toBe('deploy-123')
})

test('mismatched client deployment id short-circuits before an action', async () => {
  let ran = false
  const res = await new Spiceflow()
    .post('/api', () => {
      ran = true
      return 'should-not-run'
    })
    .handle(
      new Request('http://localhost/api?__rsc=action-id', {
        method: 'POST',
        headers: { [DEPLOYMENT_ID_HEADER]: 'deploy-old' },
        body: 'payload',
      }),
    )

  expect(ran).toBe(false)
  expect(res.status).toBe(204)
  expect(res.headers.get(DEPLOYMENT_ID_HEADER)).toBe('deploy-123')
})

test('server action with matching deployment id executes', async () => {
  const app = new Spiceflow().post('/api', () => 'action-result')
  const res = await app.handle(
    new Request('http://localhost/api?__rsc=action-id', {
      method: 'POST',
      headers: {
        [DEPLOYMENT_ID_HEADER]: 'deploy-123',
      },
      body: 'payload',
    }),
  )

  expect(res.status).not.toBe(409)
  expect(await res.text()).toContain('action-result')
})

test('action POST with an unparseable form body is a 400 and skips onError', async () => {
  const errors: unknown[] = []
  const app = new Spiceflow()
    .onError(({ error }) => {
      errors.push(error)
    })
    .page('/page', () => 'ok')
  const post = ({ path, contentType }: { path: string; contentType: string }) =>
    app.handle(
      new Request(`http://localhost${path}`, {
        method: 'POST',
        headers: { 'content-type': contentType },
        body: 'x',
      }),
    )

  const responses = await Promise.all([
    post({ path: '/page', contentType: 'multipart/form-data' }),
    post({ path: '/page', contentType: 'multipart/form-data; boundary=abc' }),
    post({ path: '/page', contentType: 'application/json' }),
    post({ path: '/page?__rsc=action-id', contentType: 'multipart/form-data' }),
  ])

  expect(responses.map((res) => res.status)).toEqual([400, 400, 400, 400])
  expect(errors).toEqual([])
})

test('action body already read by middleware still reaches onError', async () => {
  const errors: unknown[] = []
  await new Spiceflow()
    .onError(({ error }) => {
      errors.push(error)
    })
    .use(async ({ request }) => {
      await request.text()
    })
    .page('/page', () => 'ok')
    .handle(
      new Request('http://localhost/page', {
        method: 'POST',
        body: new URLSearchParams({ a: '1' }),
      }),
    )

  expect(errors).toHaveLength(1)
})

test('a missing build asset is retried, and a guard beacon reaches onError', async () => {
  const errors: string[] = []
  const app = new Spiceflow()
    .onError(({ error }) => {
      errors.push(`${error.name}: ${error.message}`)
    })
    .get('/assets/found.js', () => 'served by static middleware')

  const statuses = await Promise.all(
    ['/assets/found.js', '/assets/index-a.js', '/assets/index-a.js?__spiceflow_retry=5'].map(
      async (path) => (await app.handle(new Request(`http://localhost${path}`))).status,
    ),
  )
  const report = await app.handle(
    new Request('http://localhost/__spiceflow/asset-error', {
      method: 'POST',
      body: JSON.stringify({
        page: '/',
        deploymentId: 'deploy-122',
        attempt: 1,
        action: 'reload',
        failures: [{ url: '/assets/index-a.css', kind: 'stylesheet' }],
      }),
    }),
  )

  expect([...statuses, report.status]).toEqual([200, 307, 404, 204])
  expect(errors).toMatchInlineSnapshot(`
    [
      "AssetLoadError: Asset failed to load on /, reload 1, build deploy-122: /assets/index-a.css (stylesheet)",
    ]
  `)
})
