---
'spiceflow': patch
---

The `SPICEFLOW_ASSETS_KV` binding no longer needs an `id`. The first `wrangler deploy` creates the namespace, and later builds find it through the deployed Worker. The build before that first deploy skips the upload instead of failing.

```jsonc
// wrangler.jsonc
{
  "kv_namespaces": [{ "binding": "SPICEFLOW_ASSETS_KV" }],
}
```
