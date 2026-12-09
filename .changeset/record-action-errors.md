---
'spiceflow': patch
---

Record server action errors on traces. With a `tracer`, every server action call (`callServer` and progressive enhancement forms) runs in an `action - <name>` span that records the thrown error, like loader and page spans, so you no longer need to wrap actions in your own error reporting. Thrown Responses (`redirect()`, `json()`) and errors with a 4xx status are not recorded on any span: they are expected answers, not server errors. This also stops thrown Responses during RSC serialization from being recorded as `[object Response]` exceptions. Errors with a string `status` and a numeric `statusCode` (better-auth's `APIError`) now use `statusCode` for the response status and the public 4xx check, instead of falling back to 500.
