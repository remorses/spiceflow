---
'spiceflow': patch
---

Skip loaders and the page render when a server action throws `redirect()`.

Before, the action response still ran the current page's loaders and rendered it, even though the client navigates away and never uses that tree. This broke actions that delete the data the page needs:

```tsx
async function deleteSite(siteId: string) {
  'use server'
  await db.delete(site).where(eq(site.siteId, siteId))
  throw redirect('/app')
}
```

The `/app/:siteId` loader then threw `notFound()` inside the action response, so the redirect was lost and the client threw `Expected action response to be text/x-component but got 404`. Now the action response only carries the redirect, and the client navigates once (no extra `router.refresh()` fetch). Form actions also no longer render a blank tree before the navigation.
