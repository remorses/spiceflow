---
'spiceflow': patch
---

Handle client disconnects during SSR cleanly. The Web stream Flight injection no longer crashes the process with `Invalid state: Unable to enqueue` when the client goes away while HTML is streaming. A request aborted before the HTML shell is ready no longer runs `onError` handlers or logs `Spiceflow unhandled error: AbortError`.
