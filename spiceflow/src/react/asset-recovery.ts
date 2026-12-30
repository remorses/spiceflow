// Recovery from hashed asset files that fail to load during and after a deploy.
//
// While a deploy spreads, two builds serve traffic at the same time (about two
// minutes on Cloudflare Workers, also rolling deploys on several servers). HTML
// from one build then asks the other build for a hashed file it does not have.
// A tab left open across a deploy asks for files that no build has anymore.
//
//   GET /assets/x.js ─► version without it ─► app 404 ─► SPICEFLOW_ASSETS_KV has it ─► 200
//                                                       └─► no KV: wait, 307 to the same file, 5 times
//   404 or failed load ─► head guard script ─► reload the page (bounded, with backoff)
//                                           └─► sendBeacon POST /__spiceflow/asset-error
//   POST /__spiceflow/asset-error ─► AssetLoadError ─► app .onError() handlers
//
// The guard runs as an inline script right after <head>, before any stylesheet or
// module, so it also sees a failed client entry, when no other client code runs.

import type { AssetStore } from './asset-store.js'
import { ASSET_FAILED_GLOBAL } from './deployment.js'

/** Beacon endpoint for asset failures seen by the browser, below the Vite base path. */
export const ASSET_ERROR_PATH = '/__spiceflow/asset-error'

/** Query param that counts server-side retries of a missing asset (apps without an asset store). */
export const ASSET_RETRY_PARAM = '__spiceflow_retry'

/** Wait before each server-side retry redirect of a missing asset (about 3s in total). */
export const ASSET_RETRY_DELAYS_MS = [100, 200, 400, 800, 1600]

/** Wait before each page reload of one tab. More failures give up. */
export const RELOAD_DELAYS_MS = [0, 1000, 2000, 4000, 8000]

/** Reloads of one tab count against the same budget for this long, on any page. */
export const RELOAD_WINDOW_MS = 180_000

/** Largest beacon body the server reads. */
export const ASSET_REPORT_MAX_BYTES = 8 * 1024
const MAX_FAILURES = 10
const MAX_FIELD_LENGTH = 300

export const ASSET_FAILURE_KINDS = [
  'stylesheet',
  'script',
  'modulepreload',
  'image',
  'preload',
  'entry',
  'client-ref',
] as const

export type AssetFailureKind = (typeof ASSET_FAILURE_KINDS)[number]

export type AssetFailure = { url: string; kind: AssetFailureKind }

/** A hashed build file that failed to load in a visitor's browser. Passed to `.onError()`. */
export class AssetLoadError extends Error {
  override name = 'AssetLoadError'
  /** Page path the visitor was on, without the query. */
  page: string
  /** Deployment id of the HTML that asked for the files. */
  deploymentId: string
  /** Reload number in this tab, from 1. */
  attempt: number
  /** `reload`: the page reloads to recover. `gave-up`: reload budget used, the page stays broken. */
  action: 'reload' | 'gave-up'
  failures: AssetFailure[]

  constructor(args: {
    page: string
    deploymentId: string
    attempt: number
    action: 'reload' | 'gave-up'
    failures: AssetFailure[]
  }) {
    const files = args.failures.map((f) => `${f.url} (${f.kind})`).join(', ')
    const outcome =
      args.action === 'reload' ? `reload ${args.attempt}` : `gave up after ${args.attempt - 1} reloads`
    super(`Asset failed to load on ${args.page}, ${outcome}, build ${args.deploymentId || 'unknown'}: ${files}`)
    this.page = args.page
    this.deploymentId = args.deploymentId
    this.attempt = args.attempt
    this.action = args.action
    this.failures = args.failures
  }
}

/** `/assets/` below the Vite base: where the client build puts hashed files. */
export function assetsPrefixFor({ basePath, assetsDir }: { basePath: string; assetsDir: string }) {
  const dir = assetsDir.replace(/^\/+|\/+$/g, '')
  if (!dir) return ''
  return `${basePath}/${dir}/`
}

/**
 * The app answered 404 for a hashed client file. While a deploy spreads, it can
 * belong to the other version that serves traffic. With an asset store (KV on
 * Cloudflare) read it from there: the store keeps the files of every build. Without
 * one, wait a little and redirect to the same file, so the browser asks again and
 * can reach the other version; after the retries the 404 stays. Every other
 * response passes through.
 */
export async function recoverMissingAsset({
  request,
  response,
  assetsPrefix,
  store,
}: {
  request: Request
  response: Response
  assetsPrefix: string
  store: AssetStore | undefined
}): Promise<Response> {
  if (response.status !== 404) return response
  if (request.method !== 'GET' && request.method !== 'HEAD') return response
  const url = new URL(request.url)
  if (!url.pathname.startsWith(assetsPrefix)) return response

  if (store) {
    const stored = await store.get({ pathname: url.pathname, head: request.method === 'HEAD' })
    if (!stored) return response
    await response.body?.cancel()
    return stored
  }

  const attempt = Number(url.searchParams.get(ASSET_RETRY_PARAM) || '0')
  const delay = Number.isInteger(attempt) ? ASSET_RETRY_DELAYS_MS[attempt] : undefined
  if (delay === undefined) return response
  await response.body?.cancel()
  await sleep({ ms: delay, signal: request.signal })
  url.searchParams.set(ASSET_RETRY_PARAM, String(attempt + 1))
  return new Response(null, {
    status: 307,
    headers: { location: url.pathname + url.search, 'cache-control': 'no-store' },
  })
}

function sleep({ ms, signal }: { ms: number; signal?: AbortSignal }) {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

/** Request body as text, or undefined once it passes maxBytes (the rest is not read). */
export async function readBodyUpTo({
  request,
  maxBytes,
}: {
  request: Request
  maxBytes: number
}): Promise<string | undefined> {
  if (Number(request.headers.get('content-length') || 0) > maxBytes) return undefined
  if (!request.body) return ''
  const reader = request.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) return text + decoder.decode()
    size += value.byteLength
    if (size > maxBytes) {
      await reader.cancel()
      return undefined
    }
    text += decoder.decode(value, { stream: true })
  }
}

/** Validates a guard beacon body. Anyone can POST it, so only short, known fields pass. */
export function parseAssetErrorReport({
  body,
  assetsPrefix,
}: {
  body: string
  assetsPrefix: string
}): AssetLoadError | Error {
  if (body.length > ASSET_REPORT_MAX_BYTES) return new Error('asset error report too large')
  let data: unknown
  try {
    data = JSON.parse(body)
  } catch {
    return new Error('asset error report is not JSON')
  }
  if (!data || typeof data !== 'object') return new Error('asset error report is not an object')
  const page = field(Reflect.get(data, 'page'))
  const deploymentId = field(Reflect.get(data, 'deploymentId'))
  const attempt = Reflect.get(data, 'attempt')
  const action = Reflect.get(data, 'action')
  const rawFailures = Reflect.get(data, 'failures')
  if (!page.startsWith('/')) return new Error('asset error report has no page')
  if (typeof attempt !== 'number' || !Number.isInteger(attempt) || attempt < 1 || attempt > 100) {
    return new Error('asset error report has no attempt')
  }
  if (action !== 'reload' && action !== 'gave-up') return new Error('asset error report has no action')
  if (!Array.isArray(rawFailures)) return new Error('asset error report has no failures')

  const failures: AssetFailure[] = []
  for (const item of rawFailures.slice(0, MAX_FAILURES)) {
    if (!item || typeof item !== 'object') continue
    const url = field(Reflect.get(item, 'url'))
    const kind = Reflect.get(item, 'kind')
    if (!ASSET_FAILURE_KINDS.includes(kind)) continue
    // Client references fail by module id; every other kind names a file of this build.
    if (kind !== 'client-ref' && !url.startsWith(assetsPrefix)) continue
    if (!url) continue
    failures.push({ url, kind })
  }
  if (failures.length === 0) return new Error('asset error report has no valid failure')
  return new AssetLoadError({ page, deploymentId, attempt, action, failures })
}

function field(value: unknown) {
  return typeof value === 'string' ? value.slice(0, MAX_FIELD_LENGTH) : ''
}

// JSON inside an inline <script>: `<` must never start `</script>` or `<!--`.
function scriptJson(value: unknown) {
  return JSON.stringify(value).replace(/</g, '\\u003c')
}

/**
 * Inline script for the start of <head>. Watches hashed build files of this
 * origin: stylesheets, scripts, modulepreloads, images, the client entry and
 * client references. On a failure it reports a beacon and reloads the page,
 * at most RELOAD_DELAYS_MS.length times per tab in RELOAD_WINDOW_MS, on any page.
 * The page stays hidden while a failed stylesheet waits for its reload.
 */
export function assetGuardScript({
  assetsPrefix,
  reportPath,
  deploymentId,
}: {
  assetsPrefix: string
  reportPath: string
  deploymentId: string
}): string {
  const config = scriptJson({
    prefix: assetsPrefix,
    report: reportPath,
    id: deploymentId,
    delays: RELOAD_DELAYS_MS,
    window: RELOAD_WINDOW_MS,
  })
  return `(function(){var C=${config},K="__spiceflow_asset_recovery",failed=[],decided=null;
function file(u){try{var x=new URL(u,location.href);return x.origin===location.origin&&x.pathname.indexOf(C.prefix)===0?x.pathname:""}catch(e){return""}}
function previous(){try{var v=JSON.parse(sessionStorage.getItem(K)||"null");return v&&Date.now()-v.since<C.window?v:null}catch(e){return null}}
function decide(){var p=previous(),attempt=p?p.attempt+1:1,reload=false;if(attempt<=C.delays.length){try{sessionStorage.setItem(K,JSON.stringify({since:p?p.since:Date.now(),attempt:attempt}));reload=true}catch(e){}}return{attempt:attempt,reload:reload}}
function hide(){if(document.getElementById(K))return;var s=document.createElement("style");s.id=K;s.textContent="html{visibility:hidden!important}";(document.head||document.documentElement).appendChild(s)}
function settle(){var s=document.getElementById(K);try{navigator.sendBeacon(C.report,JSON.stringify({page:location.pathname,deploymentId:C.id,attempt:decided.attempt,action:decided.reload?"reload":"gave-up",failures:failed.slice(0,10)}))}catch(e){}
if(!decided.reload){if(s)s.remove();return}setTimeout(function(){location.reload()},C.delays[decided.attempt-1])}
function fail(u,kind){var url=kind==="client-ref"?String(u).slice(0,200):file(u);if(!url)return false;
if(!decided){decided=decide();setTimeout(settle,50)}
if(!failed.some(function(f){return f.url===url}))failed.push({url:url,kind:kind});
if(kind==="stylesheet"&&decided.reload)hide();return decided.reload}
addEventListener("error",function(e){var t=e.target,n=t&&t.tagName,k="";if(n==="LINK")k=t.rel==="stylesheet"?"stylesheet":t.rel==="modulepreload"?"modulepreload":"";else if(n==="SCRIPT")k="script";else if(n==="IMG")k="image";if(k)fail(t.href||t.src||"",k)},true);
addEventListener("vite:preloadError",function(e){var m=String(e.payload&&e.payload.message||"").match(/(https?:\\/\\/|\\/)[^\\s"']+/);if(m&&fail(m[0],"preload"))e.preventDefault()});
self.${ASSET_FAILED_GLOBAL}=fail})();`
}

/**
 * Plugin-rsc emits the client entry as `import("/assets/index-x.js")`. A failed entry
 * is a rejected promise, not an element error event, so hand it to the guard.
 */
export function wrapBootstrapScript(content: string): string {
  const match = /^import\(("[^"]+")\)$/.exec(content.trim())
  if (!match) return content
  const url = match[1]
  return `import(${url}).catch(function(e){if(!(self.${ASSET_FAILED_GLOBAL}&&self.${ASSET_FAILED_GLOBAL}(${url},"entry")))throw e})`
}
