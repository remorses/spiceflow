// Cloudflare builds: keep every build's hashed client files in the KV namespace bound
// as SPICEFLOW_ASSETS_KV, so a Worker version can serve files it does not have.
//
//   vite build ─► dist/client/assets/* ─► wrangler kv key list (expirations)
//                                     └─► wrangler kv bulk put: new files, and files
//                                         that expire within 11 months ─► KV
//   wrangler deploy ─► new version live ─► old and new HTML both find their files
//
// The upload runs at the end of `vite build`, before `wrangler deploy`, so the files
// of the new version are in KV before any visitor can ask for them. Keys are the
// request pathnames. They already contain a content hash, so an unchanged file is
// stored once and rewritten only to extend its expiry.
//
// The binding needs no `id`: the first `wrangler deploy` creates the namespace (the
// build before it skips the upload), later wrangler commands read the id from the
// deployed Worker.

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type { Plugin } from 'vite'
import { logger } from '../logger.js'
import { ASSET_STORE_BINDING, type StoredAssetMetadata } from './asset-store.js'

const execFileAsync = promisify(execFile)

/** Files expire this long after the last build that contained them. */
export const ASSET_TTL_SECONDS = 365 * 24 * 60 * 60

/** A file still in the build is rewritten (to extend its expiry) once it is this old. */
export const ASSET_REFRESH_SECONDS = 30 * 24 * 60 * 60

/** Larger files are not kept: they cost KV storage and are rarely missing (KV allows 25 MiB). */
export const ASSET_MAX_BYTES = 4 * 1024 * 1024

/** One `wrangler kv bulk put` file stays well under the 100 MB API request limit. */
const BULK_BATCH_BYTES = 40 * 1024 * 1024

const WRANGLER_TIMEOUT_MS = 10 * 60 * 1000

const CONTENT_TYPES: Record<string, string> = {
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.txt': 'text/plain; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
}

export function contentTypeFor(file: string): string {
  return CONTENT_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream'
}

/**
 * Keys to write: files KV does not have, and files whose expiry is due for a
 * refresh. `stored` maps keys to their expiration in seconds since the epoch.
 */
export function planAssetWrites({
  keys,
  stored,
  nowMs,
}: {
  keys: string[]
  stored: Map<string, number | undefined>
  nowMs: number
}): string[] {
  const refreshBefore = nowMs / 1000 + ASSET_TTL_SECONDS - ASSET_REFRESH_SECONDS
  return keys.filter((key) => {
    if (!stored.has(key)) return true
    const expiration = stored.get(key)
    return expiration !== undefined && expiration < refreshBefore
  })
}

type KvBindingConfig = { binding?: string; id?: string }

/** The built Worker config binds SPICEFLOW_ASSETS_KV, with or without an `id`. */
export function hasAssetStoreBinding({ config }: { config: { kv_namespaces?: KvBindingConfig[] } }): boolean {
  return Boolean(config.kv_namespaces?.some((kv) => kv.binding === ASSET_STORE_BINDING))
}

/**
 * wrangler resolves a binding without `id` from the deployed Worker. This error
 * means no deploy has created the namespace yet: `wrangler deploy` creates it.
 */
export function isNamespaceNotCreated(error: unknown): boolean {
  // wrangler 4.39-4.9x: "No namespace ID found for binding", 4.130+: "No KV namespace ID found for binding"
  return error instanceof Error && /No (KV )?namespace ID found/.test(error.message)
}

async function listFiles(dir: string): Promise<string[]> {
  if (!fs.existsSync(dir)) return []
  const entries = await readdir(dir, { recursive: true, withFileTypes: true })
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
}

/**
 * KV serves every stored file publicly for a year, so skip source maps (they can
 * hold source code) and `.assetsignore` patterns. `file` is relative to the client out dir.
 */
export function isPublicAsset({ file, ignore }: { file: string; ignore: string[] }): boolean {
  if (file.endsWith('.map')) return false
  return !ignore.some((pattern) => {
    const clean = pattern.replace(/^\//, '').replace(/\/$/, '')
    return (
      file === clean ||
      file.startsWith(clean + '/') ||
      path.matchesGlob(file, clean) ||
      path.matchesGlob(file, '**/' + clean)
    )
  })
}

async function readAssetsIgnore(clientOutDir: string): Promise<string[]> {
  const text = await readFile(path.join(clientOutDir, '.assetsignore'), 'utf8').catch(() => '')
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#') && !line.startsWith('!'))
}

/** KV key of a file: the pathname a browser requests, with the same percent-encoding. */
export function assetKey({ assetsPrefix, file }: { assetsPrefix: string; file: string }): string {
  return new URL(assetsPrefix + file, 'http://localhost').pathname
}

function findWranglerBin(root: string): string | Error {
  let dir = root
  while (true) {
    const bin = path.join(dir, 'node_modules', 'wrangler', 'bin', 'wrangler.js')
    if (fs.existsSync(bin)) return bin
    const parent = path.dirname(dir)
    if (parent === dir) return new Error(`Cannot find wrangler from ${root}: install it to upload ${ASSET_STORE_BINDING}`)
    dir = parent
  }
}

async function runWrangler({ root, args }: { root: string; args: string[] }): Promise<string> {
  const bin = findWranglerBin(root)
  if (bin instanceof Error) throw bin
  // The built config is already flattened for CLOUDFLARE_ENV.
  const { CLOUDFLARE_ENV: _env, ...env } = process.env
  try {
    const { stdout } = await execFileAsync(process.execPath, [bin, ...args], {
      cwd: root,
      env,
      timeout: WRANGLER_TIMEOUT_MS,
      maxBuffer: 256 * 1024 * 1024,
    })
    return stdout
  } catch (error) {
    const stderr = String(Reflect.get(Object(error), 'stderr') ?? '').trim()
    const stdout = String(Reflect.get(Object(error), 'stdout') ?? '').trim()
    throw new Error(`wrangler ${args.slice(0, 3).join(' ')} failed:\n${stderr || stdout}`, { cause: error })
  }
}

function parseKeyList(stdout: string): Map<string, number | undefined> {
  // wrangler may print a banner before the JSON array
  const json = stdout.slice(stdout.indexOf('['))
  const keys = JSON.parse(json) as Array<{ name: string; expiration?: number }>
  return new Map(keys.map((key) => [key.name, key.expiration]))
}

export async function uploadAssetsToKv({
  root,
  clientOutDir,
  rscOutDir,
  assetsDir,
  assetsPrefix,
}: {
  root: string
  clientOutDir: string
  rscOutDir: string
  /** Vite `build.assetsDir` of the client, relative to clientOutDir. */
  assetsDir: string
  assetsPrefix: string
}): Promise<void> {
  const configPath = path.join(rscOutDir, 'wrangler.json')
  const config = JSON.parse(await readFile(configPath, 'utf8').catch(() => '{}'))
  if (!hasAssetStoreBinding({ config })) return
  if (!assetsPrefix) throw new Error(`${ASSET_STORE_BINDING}: build.assetsDir is empty, so hashed files have no prefix to store`)

  const dir = path.join(clientOutDir, assetsDir)
  const ignore = await readAssetsIgnore(clientOutDir)
  const files = (await listFiles(dir)).filter((file) =>
    isPublicAsset({ file: path.posix.join(assetsDir, file), ignore }),
  )
  const keyToFile = new Map(files.map((file) => [assetKey({ assetsPrefix, file }), path.join(dir, file)]))
  const target = ['--binding', ASSET_STORE_BINDING, '--config', configPath, '--remote']

  logger.info(`${ASSET_STORE_BINDING}: checking ${keyToFile.size} hashed files in KV`)
  const listed = await runWrangler({ root, args: ['kv', 'key', 'list', '--prefix', assetsPrefix, ...target] }).catch(
    (error: unknown) => error,
  )
  if (isNamespaceNotCreated(listed)) {
    logger.info(`${ASSET_STORE_BINDING}: no namespace yet. wrangler deploy creates it, the next build uploads files`)
    return
  }
  if (typeof listed !== 'string') throw listed
  const stored = parseKeyList(listed)
  const writes = planAssetWrites({ keys: [...keyToFile.keys()], stored, nowMs: Date.now() })
  if (writes.length === 0) {
    logger.info(`${ASSET_STORE_BINDING}: all ${keyToFile.size} files already stored`)
    return
  }

  const tmp = await mkdtemp(path.join(os.tmpdir(), 'spiceflow-assets-'))
  try {
    let batch: object[] = []
    let batchBytes = 0
    let written = 0
    const flush = async () => {
      if (batch.length === 0) return
      const file = path.join(tmp, `batch-${written}.json`)
      await writeFile(file, JSON.stringify(batch))
      await runWrangler({ root, args: ['kv', 'bulk', 'put', file, ...target] })
      written += batch.length
      logger.info(`${ASSET_STORE_BINDING}: wrote ${written} of ${writes.length} files`)
      batch = []
      batchBytes = 0
    }
    for (const key of writes) {
      const file = keyToFile.get(key)!
      const size = (await stat(file)).size
      if (size > ASSET_MAX_BYTES) {
        logger.warn(`${ASSET_STORE_BINDING}: skipped ${key} (${(size / 1024 / 1024).toFixed(1)} MB, over 4 MB)`)
        continue
      }
      if (batchBytes + size > BULK_BATCH_BYTES) await flush()
      const metadata: StoredAssetMetadata = { contentType: contentTypeFor(file) }
      batch.push({
        key,
        value: (await readFile(file)).toString('base64'),
        base64: true,
        expiration_ttl: ASSET_TTL_SECONDS,
        metadata,
      })
      batchBytes += size
    }
    await flush()
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
}

/** Uploads hashed client files to SPICEFLOW_ASSETS_KV at the end of a Cloudflare `vite build`. */
export function assetUploadPlugin({
  getAssets,
}: {
  /** Resolved by the main plugin: Vite base path plus the client `build.assetsDir`. */
  getAssets: () => { dir: string; prefix: string }
}): Plugin {
  let isCloudflare = false
  let root = process.cwd()
  let clientOutDir = 'dist/client'
  let rscOutDir = 'dist/rsc'
  return {
    name: 'spiceflow:asset-upload',
    apply: 'build',
    configResolved(config) {
      isCloudflare = config.plugins.some((p) => p.name.startsWith('vite-plugin-cloudflare'))
      root = config.root
      clientOutDir = path.resolve(config.root, config.environments.client?.build?.outDir ?? 'dist/client')
      rscOutDir = path.resolve(config.root, config.environments.rsc?.build?.outDir ?? 'dist/rsc')
    },
    buildApp: {
      order: 'post',
      async handler() {
        if (!isCloudflare) return
        const { dir, prefix } = getAssets()
        await uploadAssetsToKv({ root, clientOutDir, rscOutDir, assetsDir: dir, assetsPrefix: prefix })
      },
    },
  }
}
