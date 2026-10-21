---
'spiceflow': patch
---

Cut the JS files a page preloads on first paint from about 14 to 5. React, react-dom and the spiceflow client runtime now build into one `framework` chunk (rolldown `codeSplitting` group with the `$initial` tag), and the federation import map shims are no longer modulepreloaded unless `externalizeShared` is enabled; remote components still load them on demand through the import map. The group is skipped when the client build sets its own `codeSplitting`, `advancedChunks` or `manualChunks`. Also add a `clientChunks` option to the vite plugin to put rarely rendered `"use client"` components in their own chunks:

```ts
spiceflow({
  entry: './src/main.tsx',
  clientChunks({ id }) {
    if (id.includes('/components/mermaid')) return 'mermaid'
  },
})
```
