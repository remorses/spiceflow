// Cloudflare: read hashed files of earlier and later builds from the KV namespace
// bound as SPICEFLOW_ASSETS_KV. Only requests that Workers Assets missed reach here.
//
//   GET /assets/x.js ─► Workers Assets: live version has it ─► 200 (no Worker, no KV)
//                    └─► miss ─► Worker ─► app 404 ─► KV get /assets/x.js ─► 200 or 404
import { env } from 'cloudflare:workers'
import {
  ASSET_STORE_BINDING,
  storedAssetResponse,
  type AssetStore,
  type StoredAssetMetadata,
} from './asset-store.js'

export { ASSET_STORE_BINDING, ASSET_STORE_HEADER, storedAssetResponse } from './asset-store.js'
export type { AssetStore, StoredAssetMetadata } from './asset-store.js'

type KvNamespace = {
  getWithMetadata(
    key: string,
    type: 'stream',
  ): Promise<{ value: ReadableStream | null; metadata: StoredAssetMetadata | null }>
}

export function getAssetStore(): AssetStore | undefined {
  if (import.meta.hot) return undefined
  const kv = Reflect.get(env, ASSET_STORE_BINDING) as KvNamespace | undefined
  if (!kv) return undefined
  return {
    async get({ pathname, head }) {
      const { value, metadata } = await kv.getWithMetadata(pathname, 'stream')
      if (!value) return undefined
      if (head) await value.cancel()
      return storedAssetResponse({ body: head ? null : value, metadata })
    },
  }
}
