---
$schema: https://holocron.so/frontmatter.json
title: Deployment skew between clients and servers
sidebarTitle: Deployment Skew
description: How Spiceflow detects a new deploy, recovers from hashed files that are missing during and after a deploy, and reports them to .onError().
icon: "lucide:git-branch"
prompt: |
  Write the deployment skew guide from @/spiceflow/src/react/deployment.ts,
  @/spiceflow/src/react/deployment-id.rsc.ts, @/spiceflow/src/react/asset-recovery.ts,
  @/spiceflow/src/react/asset-store.workerd.ts and @/spiceflow/src/react/entry.client.tsx.
  Explain how stale clients detect a new deploy and hard-reload, and how missing
  assets are retried, reloaded and reported.
---

# Deployment skew between clients and servers

How Spiceflow handles the case where the client is running code from an old deployment while the server has already been updated to a new one.

## Flight Data and Client References

When a server component renders JSX containing `"use client"` components, React serializes the tree into a **flight payload** — a streaming format that references client components by ID instead of embedding their code.

Each client component reference in the flight payload looks like:

```json
{ "id": "abc123", "name": "default", "chunks": [], "async": true }
```

The `id` is a **referenceKey** computed as `hash(relativeFilePath)` during the production build. The `name` is the export name (`default`, `MyComponent`, etc.). No chunk URLs appear in the flight payload — only this stable ID.

## How Client Reference IDs Are Calculated

`@vitejs/plugin-rsc` normalizes client reference IDs differently per environment:

- **Production build**: `referenceKey = hashString(relativeFilePath)` — a deterministic hash of the file's path relative to the project root. Same source tree → same hash, every time.
- **Dev mode**: a normalized URL from Vite's import analysis — changes between restarts, but that's fine since dev doesn't have deployments.

Because the hash is based on the file path (not file content or chunk hashes), the referenceKey is **stable across deployments** as long as you don't rename or move the file.

## Why the Client Loads Old URLs, Not New Ones

This is the key insight: the flight payload only contains the referenceKey (`abc123`), not a chunk URL. The chunk URL resolution happens entirely on the client side.

During the client build, `@vitejs/plugin-rsc` generates a **client references map** that gets compiled into the client bundle:

```ts
// Baked into the client JS bundle at build time
export default {
  "abc123": async () => {
    const m = await import("./user-components-f8a2c1.js")
    return m.export_abc123
  },
}
```

When the old client receives a flight payload from the new server:

```
New server renders JSX → flight payload contains ref "abc123"
    ↓
Old client's React runtime calls __webpack_require__("abc123")
    ↓
Old client looks up "abc123" in its OWN baked-in references map
    ↓
Finds it → import("./user-components-f8a2c1.js")  ← old chunk URL
    ↓
Old chunk is gone after the deploy → 404 → recovery reloads the page
```

The old client never sees or uses the new server's chunk URLs. It always resolves through its own compiled map, loading its own version of every component through the same React instance already in memory. That is also why it cannot keep working after a deploy: its chunks no longer exist (see below), so Spiceflow reloads it onto the new build.

## No Duplicate React Instances

If the flight payload contained chunk URLs directly and the client loaded them, the new chunks would bring in a second copy of React — breaking hooks, context, and everything else. But because the client always loads chunks from its own build (via its baked-in references map), there's only ever one React instance. The new server's chunk layout is irrelevant to the old client.

## Old Assets Are Gone After a Deploy

Do not count on old hashed files. **Cloudflare Workers Assets** serves only the files of the active version: after a deploy, `/assets/index-D68KR46S.js` of the previous build returns 404. Many hosts and self-hosted servers behave the same way, because a clean build output has only the new files.

A deploy also does not switch all traffic at once. On Cloudflare Workers it spreads over about **two minutes**. During that window some requests reach the old version and some reach the new one:

```
                   ┌──────────────────────────────┐
browser ── HTML ──►│ new version (has new files)  │
   │               └──────────────────────────────┘
   │               ┌──────────────────────────────┐
   └── /assets/ ──►│ old version (has old files)  │──► 404 for every new file
                   └──────────────────────────────┘
```

Both directions fail: new HTML asks the old version for new files, and old HTML asks the new version for old files. We measured it on a real Worker: for about 100 seconds after each `wrangler deploy`, most page loads had one to six missing files (entry script, framework chunk, page CSS, lazy client components).

On Cloudflare, the fix is a KV namespace bound as `SPICEFLOW_ASSETS_KV` that keeps every build's files. See [Keep assets across Cloudflare deploys](/cloudflare-assets).

## Recovery From Missing Files

Production builds of Spiceflow recover from hashed files that fail to load:

```
GET /assets/x.js ─► version without it ─► SPICEFLOW_ASSETS_KV has it ─► 200
                                         └─► no KV binding: wait, 307 to the same file (5 times, about 3s)
                                         └─► still missing ─► 404

404 or failed load ─► guard script in <head> ─► reload the page (5 times per tab, with backoff)
                                            └─► POST /__spiceflow/asset-error ─► .onError({ error: AssetLoadError })
```

1. **Asset store (Cloudflare).** With the `SPICEFLOW_ASSETS_KV` binding, `vite build` uploads the hashed files to KV and the Worker serves the ones the live version does not have. Both directions of a deploy and old tabs get their files. Setup: [Keep assets across Cloudflare deploys](/cloudflare-assets).
2. **Server retry (no asset store).** A request for a missing file under `/assets/` that reaches the server gets a short wait and a `307` to the same file, so the browser asks again and can reach the other version. After 5 retries it answers `404`.
3. **Guard script.** An inline script at the start of `<head>` listens for failed stylesheets, scripts, module preloads, images, the client entry and client components. On a failure it reloads the page. A page with a missing stylesheet stays hidden until the reload, so the visitor never sees an unstyled page.
4. **Bounded reloads.** The guard reloads at most 5 times in 3 minutes per tab, on any page (waits of 0, 1, 2, 4 and 8 seconds), counted in `sessionStorage`. When a file is really gone, the page stops reloading and stays as it is.
5. **Soft navigation and actions.** A page of the new build whose `.rsc` request reaches the old version gets a `204` with the old deployment id. The client asks again after 250 ms, 500 ms, 1 s and 2 s, instead of loading the old HTML. A page of an old build that reaches the new version hard-navigates to the new HTML.

### Error tracking

The guard sends every failure to `POST /__spiceflow/asset-error`, also when the reload fixed the page and when the client entry never ran. Spiceflow passes it to your `.onError()` handlers as an `AssetLoadError`:

```ts
import { AssetLoadError, Spiceflow } from 'spiceflow'

export const app = new Spiceflow().onError(({ error }) => {
  if (error instanceof AssetLoadError) {
    // error.action: 'reload' | 'gave-up', error.failures: [{ url, kind }]
    captureException(error, { tags: { kind: 'asset-load' } })
  }
})
```

Reports with `action: 'reload'` are normal during a deploy. `gave-up` means a visitor kept a broken page: alert on those.

### What each failure does

| Failure | What the visitor sees without recovery | With KV asset store | Without it |
| --- | --- | --- | --- |
| Entry script (`/assets/index-*.js`) | Page renders but nothing is interactive | Served from KV | Server retry, then reload |
| Lazy client component chunk | Error boundary or blank section | Served from KV | Server retry, then reload |
| `modulepreload` | Entry import fails later | Served from KV | Server retry, then reload |
| Page CSS | Unstyled page | Served from KV | Server retry, then hidden page and reload |
| Images and fonts under `/assets/` | Broken image, fallback font | Served from KV | Server retry; images also reload |
| Soft navigation (`.rsc`) to an older server | Hard load of the old HTML | Client retries the request, up to about 4s | Same |
| Soft navigation from a stale tab | Old client renders new payload | Server answers 204, client hard-navigates | Same |
| Server action from a stale tab or to an older server | Action runs on mismatched code | Server skips it (204), client retries or hard-navigates | Same |
| Prerendered pages | No failure: a version reads its own prerendered files | Nothing needed | Nothing needed |
| HTML cached by a CDN or browser | Old HTML asks for files no version has | Served from KV for one year | Reload, then `gave-up` report |

Recovery runs only in production builds. Dev has no deployment id and no hashed files.

## Spiceflow's Approach

Spiceflow resolves client components through the client's own references map, so an old client never loads chunks of a new build. Each production build also stamps a unique **deployment ID** (build timestamp plus random suffix), available via `getDeploymentId()`. Every flight response carries it in `x-spiceflow-deployment-id`.

When the deployment id of a `.rsc` request differs from the server's, the server skips the page or action work and returns `204`. The client then retries (server older than the page) or hard-navigates to the document URL (page older than the server). This prevents an old client from running against a new server, where client references may not exist or props may have changed.

## Encryption of Bound Arguments

`@vitejs/plugin-rsc` encrypts **bound arguments** (closure-captured values) in server actions using AES-256-GCM. This protects server-side data that gets serialized into the RSC payload when an inline `"use server"` function captures variables from a server component.

By default the encryption key is randomly generated per build — meaning bound args encrypted by build N cannot be decrypted by build N+1. To make bound args survive across deployments, set the `RSC_ENCRYPTION_KEY` environment variable to a stable base64-encoded 32-byte key.

This only matters for inline server actions that capture variables. Top-level exported actions (in dedicated `"use server"` files) have no closures, so there's nothing to encrypt.

## Summary

```diagram
┌──────────────────────────────────────────────────────────────────────┐
│                What happens across deployments?                      │
├──────────────────────┬───────────────────────────────────────────────┤
│ Client navigation    │ Stale client hard-navigates (204 + header)    │
│ Server action call   │ Skipped on mismatch, then retry or reload     │
│ Action bound args    │ Needs stable RSC_ENCRYPTION_KEY if used       │
│ Client ref IDs       │ Stable (hash of file path)                    │
│ Old chunk URLs       │ Kept in KV (SPICEFLOW_ASSETS_KV) for 1 year   │
│ Missing asset        │ KV or server retry, then bounded reload       │
│ Asset failures       │ AssetLoadError in .onError()                  │
│ React instance       │ Always one — no duplicates                    │
└──────────────────────┴───────────────────────────────────────────────┘
```
