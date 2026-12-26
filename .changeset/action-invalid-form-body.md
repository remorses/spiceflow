---
'spiceflow': patch
---

A POST to a page with a body that is not a valid form (for example a bot that sends `multipart/form-data` without a boundary) now returns 400. Before, it called `onError` and returned 500, so scanners filled error trackers with `No boundary string in Content-Type header`.
