---
'spiceflow': patch
---

Fix `loaderData` typed as `never` when a loader returns a union, for example `{ org: null }` from one branch and `{ org: { name } }` from another. Merged loader data now intersects whole loader results instead of each union member, so `if (!loaderData.org) return` narrows as expected.
