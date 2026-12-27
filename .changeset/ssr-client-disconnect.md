---
'spiceflow': patch
---

A client that disconnects while a page renders no longer creates an error. The request ends with status 499, `onError` is not called, and the `ssr.render` span does not record an exception. Before, React could wrap the abort in a generic `An error occurred in the Server Components render` error, which was reported as a 500.
