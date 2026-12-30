// Hashed client files of earlier builds, kept in a Cloudflare KV namespace bound as
// SPICEFLOW_ASSETS_KV. Cloudflare Workers Assets only serves the files of the live
// version, so the Worker reads a missing /assets/ file from KV (asset-store.workerd.ts).
// `vite build` uploads the files (asset-upload.ts). This default is the noop fallback.

/** Fixed binding name of the KV namespace that keeps hashed files of every build. */
export const ASSET_STORE_BINDING = 'SPICEFLOW_ASSETS_KV'

/** Response header on files served from the asset store. */
export const ASSET_STORE_HEADER = 'x-spiceflow-asset-store'

/** KV metadata stored with each file. */
export type StoredAssetMetadata = { contentType?: string }

export type AssetStore = {
  /** The stored file at this pathname, or undefined when the store does not have it. */
  get(args: { pathname: string; head: boolean }): Promise<Response | undefined>
}

export function storedAssetResponse({
  body,
  metadata,
}: {
  body: ReadableStream | null
  metadata: StoredAssetMetadata | null
}): Response {
  return new Response(body, {
    headers: {
      'content-type': metadata?.contentType || 'application/octet-stream',
      'cache-control': 'public, max-age=31536000, immutable',
      [ASSET_STORE_HEADER]: 'hit',
    },
  })
}

export function getAssetStore(): AssetStore | undefined {
  return undefined
}
