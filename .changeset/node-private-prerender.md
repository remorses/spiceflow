---
'spiceflow': patch
---

Serve prerendered `staticPage()` and `staticGet()` responses from files on Node.js and Vercel. Before, Node wrote `.html` files to `dist/client/` but rendered `/about` live on every request, ran `staticGet()` handlers again at runtime, and missed `.rsc` files with a base path, while Vercel's CDN served the public `.html`, `.rsc` and `staticGet` files without running middleware. Now the build stores them in `dist/rsc/prerendered/` (numbered files plus `manifest.json`, same layout as Cloudflare). The server returns them after `.use()` middleware with an `x-spiceflow-prerendered: 1` header, and they are never public. `__prerender.json` and the `_headers` rule for `*.rsc` are no longer written.
