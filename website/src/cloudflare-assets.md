---
$schema: https://holocron.so/frontmatter.json
title: Keep assets across Cloudflare deploys
sidebarTitle: Assets Across Deploys
description: Store every build's hashed JS and CSS in a KV namespace, so pages keep working while a Cloudflare deploy spreads and in tabs left open across a deploy.
icon: "lucide:archive"
prompt: |
  Write the Cloudflare asset store guide from @/spiceflow/src/react/asset-upload.ts,
  @/spiceflow/src/react/asset-store.workerd.ts and @/spiceflow/src/react/asset-recovery.ts.
  Explain why deploys break pages, the KV setup (binding without id), uploads, expiry, cost and environments.
---

# Keep assets across Cloudflare deploys

Add one KV binding and every build's hashed files stay available, so visitors never get a page with missing JS or CSS during or after a deploy.

```jsonc
// wrangler.jsonc
{
  "kv_namespaces": [{ "binding": "SPICEFLOW_ASSETS_KV" }],
}
```

No `id` and no Vite option. `vite build` uploads the files, the Worker serves them when Workers Assets does not have them.

## Why deploys break pages

Cloudflare Workers Assets serves **only the files of the live version**. A `wrangler deploy` also does not switch all traffic at once: for about two minutes, some requests reach the old version and some reach the new one.

```
                    ┌───────────────────────────────┐
browser ─── HTML ──►│ new version: index-B2.js      │
   │                └───────────────────────────────┘
   │                ┌───────────────────────────────┐
   └── index-B2.js ►│ old version: index-A1.js only │──► 404, page without JS
                    └───────────────────────────────┘
```

Both directions fail. New HTML asks the old version for new files, and old HTML asks the new version for old files. A tab left open across a deploy asks for old files that no version has anymore. Visitors see an unstyled page, buttons that do nothing, or `Failed to fetch dynamically imported module`. On kimaki.dev, most page loads in the first 100 seconds after a deploy had one to six missing files.

## How the asset store works

```
vite build ──► dist/client/assets/* ──► KV SPICEFLOW_ASSETS_KV (new files only)
wrangler deploy ──► new version live

GET /assets/index-B2.js ──► Workers Assets has it ──► 200, no Worker, no KV
                        └─► missing ──► Worker ──► KV ──► 200 from KV
                                                   └─► not in KV ──► 404 ──► page reload guard
```

1. **Upload at the end of `vite build`.** Spiceflow lists the keys in KV with `wrangler kv key list`, then writes the files KV does not have with `wrangler kv bulk put`. This happens before `wrangler deploy`, so the files of the new version are in KV before any visitor can ask for them. The old version can then serve them too.
2. **Keys are request paths**, like `/assets/index-B2.js`. Source maps (they can hold your source code), files matched by `.assetsignore` and files over 4 MB are never uploaded. File names already contain a content hash, so an unchanged file is stored once, and each deploy writes only the files that changed.
3. **Serve on a miss.** Requests that Workers Assets can answer never run the Worker or read KV. Only a missing file under `/assets/` reaches the Worker, which reads it from KV and answers with its content type and `cache-control: public, max-age=31536000, immutable`. These responses carry `x-spiceflow-asset-store: hit`.
4. **Expiry.** A file expires one year after the last build that contained it. A file that stays in your builds is written again once a month to extend its expiry, so builds do not rewrite every file.

## Setup

### 1. Add the binding

The binding name is fixed: `SPICEFLOW_ASSETS_KV`. Bindings are not inherited by environments, so add it to each one:

```jsonc
// wrangler.jsonc
{
  "name": "my-app",
  // Keeps every build's /assets/ files, so pages work while a deploy spreads.
  // https://getspiceflow.com/cloudflare-assets
  "kv_namespaces": [{ "binding": "SPICEFLOW_ASSETS_KV" }],
  "env": {
    "preview": {
      "kv_namespaces": [{ "binding": "SPICEFLOW_ASSETS_KV" }],
    },
  },
}
```

### 2. Deploy twice

Without an `id`, the first `wrangler deploy` creates the namespace and binds it to the Worker. The `vite build` before it skips the upload. Every build after it finds the namespace through the deployed Worker and uploads the files. Each Worker (production, `preview`) gets its own namespace.

To use a namespace you created yourself, add its `id`. Build and Worker then use that one:

```bash
npx wrangler kv namespace create my-app-assets
```

### 3. Credentials for the build

`vite build` now talks to Cloudflare, like `wrangler deploy`. Locally the `wrangler login` session works. In CI, the `CLOUDFLARE_API_TOKEN` needs **Workers KV Storage: Edit**, and `CLOUDFLARE_ACCOUNT_ID` must be set when the token can access several accounts.

When the upload fails, the build fails. A build that deployed without its files in KV would break pages again.

The first two deploys with the binding are not protected yet: the first creates the namespace, the second uploads the files of the new version but replaces a version with none in KV. Every deploy after them is.

### 4. Check it

After two deploys, ask the current version for a file of the previous build:

```bash
curl -sI https://my-app.com/assets/index-A1.js | grep -i 'x-spiceflow-asset-store\|content-type'
# content-type: text/javascript; charset=utf-8
# x-spiceflow-asset-store: hit
```

## Cost

KV bills per key read, key written, list call and GB stored. Asset requests that Workers Assets answers cost nothing extra.

| Operation | When | Free plan | Paid plan |
| --- | --- | --- | --- |
| Write | each new or changed file per build, plus monthly refreshes | 1,000 / day | 1M / month included |
| List | one per 1,000 files per build | 1,000 / day | 1M / month included |
| Read | only requests for files the live version does not have | 100,000 / day | 10M / month included |
| Storage | every file built in the last year | 1 GB | 1 GB included, then $0.50 / GB-month |

A site like kimaki.dev (95 files, 3.4 MB of assets) writes about 100 keys on the first build and a few dozen per deploy after that. Reads happen only in the two minutes after a deploy and from old tabs. With 30 deploys a month that changed 1 MB each, a year of files is about 0.4 GB. That stays inside the free plan.

On the free plan, keep builds under 1,000 written files per day. Builds that change every file (for example a dependency update) write all of them.

## Without the asset store

Apps without the binding still recover, but visitors can notice it:

- **Server retry.** A request for a missing `/assets/` file gets a short wait and a `307` to the same file, five times in about 3 seconds, so the browser can reach the other version while a deploy spreads. Only misses under `/assets/` get it; other 404s stay plain.
- **Page reload guard.** An inline script reloads the page when a hashed file fails to load, at most 5 times per tab in 3 minutes.

With the binding, the server retry is skipped: a file that KV does not have is really gone and gets a plain `404`. The reload guard stays on in both cases, for files that expired, pages cached longer than a year and network errors. Every failure reaches `.onError()` as an `AssetLoadError`. See [Deployment Skew](/deployment-skew#recovery-from-missing-files).
