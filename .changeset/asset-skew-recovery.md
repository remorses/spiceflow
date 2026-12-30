---
'spiceflow': minor
---

Keep pages working while a deploy spreads, and report files that fail to load to `.onError()`.

Cloudflare Workers Assets serves only the files of the live version, and a deploy takes about two minutes to reach every location. In that window new HTML asks the old version for new files and old HTML asks the new version for old files. Tabs left open across a deploy ask for files that no version has. Visitors got unstyled pages, dead buttons and `Failed to fetch dynamically imported module`.

**Asset store on Cloudflare.** Bind a KV namespace as `SPICEFLOW_ASSETS_KV`. At the end of `vite build`, before `wrangler deploy`, Spiceflow uploads the hashed files under `/assets/` that KV does not have yet. The Worker serves a file that the live version is missing from KV. Files expire one year after the last build that contained them. Spiceflow never creates the namespace: a binding without `id` fails the build with the command to run.

```jsonc
// wrangler.jsonc
{
  "kv_namespaces": [{ "binding": "SPICEFLOW_ASSETS_KV", "id": "<namespace id>" }],
}
```

Setup, cost and environments: https://getspiceflow.com/cloudflare-assets

**Recovery on every host.** Production builds also:

- add an inline guard script at the start of `<head>`. It reloads the page when a stylesheet, script, module preload, image, the client entry or a client component fails to load. A page with a missing stylesheet stays hidden until the reload. At most 5 reloads per tab in 3 minutes, so a file that is really gone never causes an endless reload loop
- without an asset store, answer a request for a missing `/assets/` file with a short wait and a `307` to the same file (5 times, about 3s), so the browser can reach the version that has it
- retry a soft navigation or server action whose `.rsc` request reached an older server, instead of loading the old HTML
- send each failure to `POST /__spiceflow/asset-error` and pass it to `.onError()` as an `AssetLoadError`, also when the reload fixed the page or the client entry never ran

```ts
import { AssetLoadError, Spiceflow } from 'spiceflow'

export const app = new Spiceflow().onError(({ error }) => {
  if (error instanceof AssetLoadError) {
    // error.action: 'reload' | 'gave-up', error.failures: [{ url, kind }]
    captureException(error)
  }
})
```
