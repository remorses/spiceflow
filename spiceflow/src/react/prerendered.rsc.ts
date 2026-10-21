// Node: serve staticPage() and staticGet() responses prerendered at build time.
// The files live in dist/rsc/prerendered/, outside the public client folder,
// so serveStatic and CDNs (Vercel static/) never serve them before middleware.
//
//   GET /about ─► middleware ─► manifest.json has /about ─► dist/rsc/prerendered/3-html
//                           └─► no entry, dev, or prerender step ─► render live
import { openAsBlob } from 'node:fs'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { prerenderedDir } from '#spiceflow-dirs'
import { PRERENDERED_HEADER } from './deployment.js'
import { findPrerenderedFile, type PrerenderedManifest } from './prerendered.js'

// Build output never changes while the server runs, so a missing manifest is cached too
let manifestPromise: Promise<PrerenderedManifest | undefined> | undefined

export async function readPrerendered({
  request,
  path: routePath,
  rsc,
}: {
  request: Request
  path: string
  rsc: boolean
}): Promise<Response | undefined> {
  if (import.meta.hot || !prerenderedDir) return undefined
  if (request.method !== 'GET' && request.method !== 'HEAD') return undefined
  // The prerender step itself must render live
  if (globalThis.__SPICEFLOW_PRERENDER) return undefined

  manifestPromise ??= readFile(path.join(prerenderedDir, 'manifest.json'), 'utf8').then(
    (text) => JSON.parse(text) as PrerenderedManifest,
    () => undefined,
  )
  const stored = findPrerenderedFile({ manifest: await manifestPromise, path: routePath, rsc })
  if (!stored) return undefined

  const body = await openAsBlob(path.join(prerenderedDir, stored.file)).catch(() => undefined)
  if (!body) return undefined
  const headers = new Headers({ [PRERENDERED_HEADER]: '1' })
  if (stored.contentType) headers.set('content-type', stored.contentType)
  return new Response(body, { headers })
}
