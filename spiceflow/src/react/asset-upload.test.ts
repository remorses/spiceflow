import { describe, expect, test } from 'vitest'
import {
  ASSET_REFRESH_SECONDS,
  ASSET_TTL_SECONDS,
  assetKey,
  contentTypeFor,
  isNamespaceNotCreated,
  isPublicAsset,
  planAssetWrites,
} from './asset-upload.js'

describe('planAssetWrites', () => {
  test('writes new files and refreshes files 30 days after their last write', () => {
    const nowMs = 1_800_000_000_000
    const now = nowMs / 1000
    const writtenAgo = (seconds: number) => now - seconds + ASSET_TTL_SECONDS
    const stored = new Map<string, number | undefined>([
      ['/assets/written-today.js', writtenAgo(0)],
      ['/assets/written-29-days-ago.js', writtenAgo(ASSET_REFRESH_SECONDS - 86_400)],
      ['/assets/written-31-days-ago.js', writtenAgo(ASSET_REFRESH_SECONDS + 86_400)],
      ['/assets/no-expiry.js', undefined],
      ['/assets/old-build-only.js', writtenAgo(0)],
    ])
    const keys = [
      '/assets/written-today.js',
      '/assets/written-29-days-ago.js',
      '/assets/written-31-days-ago.js',
      '/assets/no-expiry.js',
      '/assets/new.js',
    ]
    expect(planAssetWrites({ keys, stored, nowMs })).toMatchInlineSnapshot(`
      [
        "/assets/written-31-days-ago.js",
        "/assets/new.js",
      ]
    `)
  })
})

test('isNamespaceNotCreated matches old and new wrangler messages', () => {
  const messages = [
    'No namespace ID found for binding "SPICEFLOW_ASSETS_KV". Add one to your wrangler config file',
    'No KV namespace ID found for binding "SPICEFLOW_ASSETS_KV" in the deployed Worker settings',
    'Authentication error [code: 10000]',
  ]
  expect(messages.map((m) => isNamespaceNotCreated(new Error(m)))).toEqual([true, true, false])
})

test('contentTypeFor', () => {
  expect(['a.js', 'a.css', 'a.woff2', 'a.SVG', 'a.bin'].map(contentTypeFor)).toMatchInlineSnapshot(`
    [
      "text/javascript; charset=utf-8",
      "text/css; charset=utf-8",
      "font/woff2",
      "image/svg+xml",
      "application/octet-stream",
    ]
  `)
})

test('asset keys match browser pathnames, private files are skipped', () => {
  expect(assetKey({ assetsPrefix: '/docs/assets/', file: 'logo café-YOFJeqs9.png' })).toBe(
    '/docs/assets/logo%20caf%C3%A9-YOFJeqs9.png',
  )
  const ignore = ['wrangler.json', '.dev.vars', 'assets/private/', '*.txt']
  expect(
    ['assets/a.js', 'assets/a.js.map', 'assets/private/x.js', 'assets/notes.txt', 'assets/wrangler.json'].filter((file) =>
      isPublicAsset({ file, ignore }),
    ),
  ).toEqual(['assets/a.js'])
})
