import vm from 'node:vm'
import { describe, expect, test } from 'vitest'
import {
  AssetLoadError,
  assetGuardScript,
  parseAssetErrorReport,
  readBodyUpTo,
  recoverMissingAsset,
  wrapBootstrapScript,
} from './asset-recovery.js'
import { storedAssetResponse } from './asset-store.js'

// Runs the guard script in a fake page. sessionStorage and the clock outlive
// documents, like a browser tab that reloads.
function createTab() {
  const storage = new Map<string, string>()
  const beacons: Array<Record<string, unknown>> = []
  let now = 1_000_000
  let reloads = 0

  function openDocument({ path = '/docs' }: { path?: string } = {}) {
    const listeners: Record<string, Array<(event: any) => void>> = {}
    const timers: Array<() => void> = []
    const nodes: Array<{ id: string }> = []
    let reloaded = false
    const window: Record<string, any> = {
      URL,
      JSON,
      String,
      Date: { now: () => now },
      location: {
        pathname: path,
        search: '',
        origin: 'https://site.test',
        href: `https://site.test${path}`,
        reload: () => {
          reloaded = true
          reloads++
        },
      },
      sessionStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
      },
      navigator: {
        sendBeacon: (_url: string, body: string) => beacons.push(JSON.parse(body)),
      },
      document: {
        getElementById: (id: string) => nodes.find((node) => node.id === id) ?? null,
        createElement: () => ({ id: '', textContent: '', remove() {} }),
        head: { appendChild: (node: { id: string }) => nodes.push(node) },
      },
      addEventListener: (type: string, listener: (event: any) => void) => {
        ;(listeners[type] ??= []).push(listener)
      },
      setTimeout: (fn: () => void) => timers.push(fn),
    }
    window.self = window
    vm.runInNewContext(
      assetGuardScript({ assetsPrefix: '/assets/', reportPath: '/__spiceflow/asset-error', deploymentId: 'build-2' }),
      window,
    )
    return {
      failStylesheet(href: string) {
        for (const listener of listeners.error ?? []) {
          listener({ target: { tagName: 'LINK', rel: 'stylesheet', href } })
        }
      },
      failEntry(url: string): boolean {
        return window.__spiceflow_asset_failed(url, 'entry')
      },
      runTimers() {
        while (timers.length) timers.shift()!()
        return reloaded
      },
      hidden: () => nodes.length > 0,
    }
  }

  return {
    openDocument,
    beacons,
    reloads: () => reloads,
    advance: (ms: number) => {
      now += ms
    },
  }
}

describe('assetGuardScript', () => {
  test('reloads a page with a missing stylesheet 5 times, then gives up', () => {
    const tab = createTab()
    const pages: string[] = []
    // A file that is really gone: every document fails again
    for (let i = 0; i < 8; i++) {
      const page = tab.openDocument()
      page.failStylesheet('https://site.test/assets/index-gone.css')
      const hidden = page.hidden()
      const reloaded = page.runTimers()
      pages.push(`hidden=${hidden} reloaded=${reloaded}`)
      if (!reloaded) break
      tab.advance(1000)
    }
    expect(pages).toMatchInlineSnapshot(`
      [
        "hidden=true reloaded=true",
        "hidden=true reloaded=true",
        "hidden=true reloaded=true",
        "hidden=true reloaded=true",
        "hidden=true reloaded=true",
        "hidden=false reloaded=false",
      ]
    `)
    expect(tab.beacons.map((b) => `${b.attempt} ${b.action}`)).toMatchInlineSnapshot(`
      [
        "1 reload",
        "2 reload",
        "3 reload",
        "4 reload",
        "5 reload",
        "6 gave-up",
      ]
    `)
    expect(tab.beacons[0]).toMatchInlineSnapshot(`
      {
        "action": "reload",
        "attempt": 1,
        "deploymentId": "build-2",
        "failures": [
          {
            "kind": "stylesheet",
            "url": "/assets/index-gone.css",
          },
        ],
        "page": "/docs",
      }
    `)
  })

  test('shares one reload budget across pages of a tab', () => {
    const tab = createTab()
    const pages = ['/a', '/b', '/a', '/b', '/a', '/b', '/a']
    const reloaded = pages.map((path) => {
      const page = tab.openDocument({ path })
      page.failEntry('/assets/index-a.js')
      return page.runTimers()
    })
    expect(reloaded).toEqual([true, true, true, true, true, false, false])
    expect(tab.beacons.map((b) => `${b.page} ${b.attempt}`).slice(0, 3)).toEqual(['/a 1', '/b 2', '/a 3'])
  })

  test('starts a new reload budget once the window has passed', () => {
    const tab = createTab()
    for (let i = 0; i < 6; i++) {
      const page = tab.openDocument()
      page.failEntry('/assets/index-a.js')
      page.runTimers()
    }
    expect(tab.reloads()).toBe(5)
    tab.advance(181_000)
    const page = tab.openDocument()
    expect(page.failEntry('/assets/index-a.js')).toBe(true)
    page.runTimers()
    expect(tab.reloads()).toBe(6)
  })

  test('ignores files outside the build assets', () => {
    const tab = createTab()
    const page = tab.openDocument()
    page.failStylesheet('https://cdn.other.test/assets/x.css')
    page.failStylesheet('https://site.test/public/logo.css')
    expect(page.failEntry('https://cdn.other.test/assets/x.js')).toBe(false)
    page.runTimers()
    expect(tab.beacons).toEqual([])
    expect(tab.reloads()).toBe(0)
  })
})

describe('recoverMissingAsset', () => {
  const aborted = AbortSignal.abort()
  const notFound = () => new Response('Not Found', { status: 404 })

  test('without a store, redirects a missing asset to itself, then keeps the 404', async () => {
    const statuses: string[] = []
    let url = 'https://site.test/assets/index-a.js'
    for (let i = 0; i < 8; i++) {
      const response = await recoverMissingAsset({
        request: new Request(url, { signal: aborted }),
        response: notFound(),
        assetsPrefix: '/assets/',
        store: undefined,
      })
      statuses.push(`${response.status} ${response.headers.get('location') ?? ''}`.trim())
      if (response.status !== 307) break
      url = new URL(response.headers.get('location')!, url).href
    }
    expect(statuses).toMatchInlineSnapshot(`
      [
        "307 /assets/index-a.js?__spiceflow_retry=1",
        "307 /assets/index-a.js?__spiceflow_retry=2",
        "307 /assets/index-a.js?__spiceflow_retry=3",
        "307 /assets/index-a.js?__spiceflow_retry=4",
        "307 /assets/index-a.js?__spiceflow_retry=5",
        "404",
      ]
    `)
  })

  test('passes through found files, other paths and other methods', async () => {
    const found = new Response('js', { status: 200 })
    const store = { get: async () => new Response('from store') }
    const results = await Promise.all([
      recoverMissingAsset({ request: new Request('https://site.test/assets/x.js'), response: found, assetsPrefix: '/assets/', store }),
      recoverMissingAsset({ request: new Request('https://site.test/docs/assets/x.js'), response: notFound(), assetsPrefix: '/assets/', store }),
      recoverMissingAsset({
        request: new Request('https://site.test/assets/x.js', { method: 'POST' }),
        response: notFound(),
        assetsPrefix: '/assets/',
        store,
      }),
    ])
    expect(results.map((r) => r.status)).toEqual([200, 404, 404])
    expect(results[0]).toBe(found)
  })
})

test('with a store, serves the file of another build and never redirects', async () => {
  const files: Record<string, string> = { '/assets/old-a.js': 'old build' }
  const store = {
    get: async ({ pathname }: { pathname: string }) =>
      files[pathname] === undefined
        ? undefined
        : storedAssetResponse({ body: new Response(files[pathname]).body, metadata: { contentType: 'text/javascript' } }),
  }
  const results = await Promise.all(
    ['/assets/old-a.js', '/assets/gone.js'].map(async (path) => {
      const response = await recoverMissingAsset({
        request: new Request(`https://site.test${path}`),
        response: new Response('Not Found', { status: 404 }),
        assetsPrefix: '/assets/',
        store,
      })
      return `${path} ${response.status} ${response.headers.get('content-type')} ${response.headers.get('cache-control')} ${await response.text()}`
    }),
  )
  expect(results).toMatchInlineSnapshot(`
    [
      "/assets/old-a.js 200 text/javascript public, max-age=31536000, immutable old build",
      "/assets/gone.js 404 text/plain;charset=UTF-8 null Not Found",
    ]
  `)
})

describe('parseAssetErrorReport', () => {
  test('keeps known kinds and files of this build only', () => {
    const error = parseAssetErrorReport({
      assetsPrefix: '/assets/',
      body: JSON.stringify({
        page: '/docs/x',
        deploymentId: 'my8xonph-d3e8db13',
        attempt: 2,
        action: 'reload',
        failures: [
          { url: '/assets/index-a.css', kind: 'stylesheet' },
          { url: '/assets/index-a.js', kind: 'entry' },
          { url: 'https://evil.test/x.js', kind: 'script' },
          { url: '/assets/x.js', kind: 'made-up' },
          { url: '2f3cb2f27aaf', kind: 'client-ref' },
        ],
      }),
    })
    expect(error).toBeInstanceOf(AssetLoadError)
    expect(error.message).toMatchInlineSnapshot(
      `"Asset failed to load on /docs/x, reload 2, build my8xonph-d3e8db13: /assets/index-a.css (stylesheet), /assets/index-a.js (entry), 2f3cb2f27aaf (client-ref)"`,
    )
  })

  test('rejects bodies that are not a report', () => {
    const results = [
      'not json',
      JSON.stringify({ page: '/x', attempt: 1, action: 'reload', failures: [] }),
      JSON.stringify({ page: '/x', attempt: 0, action: 'reload', failures: [{ url: '/assets/a.js', kind: 'script' }] }),
      JSON.stringify({ page: 'x', attempt: 1, action: 'gave-up', failures: [{ url: '/assets/a.js', kind: 'script' }] }),
      'x'.repeat(9000),
    ].map((body) => parseAssetErrorReport({ body, assetsPrefix: '/assets/' }).message)
    expect(results).toMatchInlineSnapshot(`
      [
        "asset error report is not JSON",
        "asset error report has no valid failure",
        "asset error report has no attempt",
        "asset error report has no page",
        "asset error report too large",
      ]
    `)
  })
})

test('readBodyUpTo stops reading a body without content-length past the limit', async () => {
  let pulled = 0
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled++
      controller.enqueue(new Uint8Array(4096))
    },
  })
  const request = new Request('https://site.test/x', { method: 'POST', body, duplex: 'half' } as RequestInit)
  expect(await readBodyUpTo({ request, maxBytes: 8192 })).toBe(undefined)
  expect(pulled).toBeLessThanOrEqual(4)
  expect(await readBodyUpTo({ request: new Request('https://site.test/x', { method: 'POST', body: 'ok' }), maxBytes: 8192 })).toBe('ok')
})

describe('wrapBootstrapScript', () => {
  test('hands a failed client entry to the guard', () => {
    expect(wrapBootstrapScript('import("/assets/index-a.js")')).toMatchInlineSnapshot(
      `"import("/assets/index-a.js").catch(function(e){if(!(self.__spiceflow_asset_failed&&self.__spiceflow_asset_failed("/assets/index-a.js","entry")))throw e})"`,
    )
    expect(wrapBootstrapScript('await import("/x.js");')).toBe('await import("/x.js");')
  })
})
