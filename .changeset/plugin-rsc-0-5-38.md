---
'spiceflow': patch
---

Update `@vitejs/plugin-rsc` to 0.5.38 and React to 19.3.1. This brings the plugin-rsc security fixes: encrypted `"use server"` closures are now bound to their action id, and Server Function source is no longer included in client sourcemaps. Bound closure arguments encrypted by an older build no longer decrypt after you deploy, even with a fixed `RSC_ENCRYPTION_KEY`.
