// Prerendered responses served by the app itself, after middleware.
// Node reads them from dist/rsc/prerendered/ (prerendered.rsc.ts), Cloudflare
// from static assets under /cdn-cgi/ (prerendered.workerd.ts). Both folders are
// private, so middleware always runs first. This default is the noop fallback.

/** One stored response. `file` is relative to the folder holding `manifest.json`. */
export type PrerenderedFile = { file: string; contentType?: string }

/** `manifest.json` written next to the files. Keys are route paths like `/about`. */
export type PrerenderedManifest = {
  routes: Record<string, { html?: PrerenderedFile; rsc?: PrerenderedFile; body?: PrerenderedFile }>
}

export function findPrerenderedFile({
  manifest,
  path,
  rsc,
}: {
  manifest: PrerenderedManifest | undefined
  path: string
  rsc: boolean
}): PrerenderedFile | undefined {
  const entry = manifest?.routes[path.replace(/\/$/, '') || '/']
  return entry?.body ?? (rsc ? entry?.rsc : entry?.html)
}

export async function readPrerendered(_options: {
  request: Request
  path: string
  rsc: boolean
}): Promise<Response | undefined> {
  return undefined
}
