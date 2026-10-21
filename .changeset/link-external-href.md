---
'spiceflow': patch
---

Accept absolute `http://` and `https://` URLs in typed `Link` `href` and `router.push` when the app is registered with `SpiceflowRegister`. Before, `<Link href="https://example.com">` failed to typecheck even though external links already worked at runtime.
