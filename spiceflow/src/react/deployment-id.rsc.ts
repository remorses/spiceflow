// RSC-environment deployment id loader. Returns the build timestamp set by
// the Vite plugin. Resolved via package.json #deployment-id import map under
// the "react-server" condition — only runs inside Vite RSC builds.

let deploymentIdPromise: Promise<string> | undefined

export async function getDeploymentId(): Promise<string> {
  if (!deploymentIdPromise) {
    deploymentIdPromise = loadRuntimeDeploymentId()
  }
  return deploymentIdPromise
}

let prerenderTokenPromise: Promise<string> | undefined

/** Per-build token for the prerender routes endpoint. Empty in dev. */
export async function getPrerenderToken(): Promise<string> {
  prerenderTokenPromise ??= (async () => {
    if (import.meta.hot) return ''
    try {
      const { prerenderToken } = await import('virtual:spiceflow-deployment-id')
      return prerenderToken ?? ''
    } catch {
      return ''
    }
  })()
  return prerenderTokenPromise
}

let assetsPrefixPromise: Promise<string> | undefined

/** `/assets/` below the Vite base, where hashed client files live. Empty in dev. */
export async function getAssetsPrefix(): Promise<string> {
  assetsPrefixPromise ??= (async () => {
    if (import.meta.hot) return ''
    try {
      const { assetsPrefix } = await import('virtual:spiceflow-deployment-id')
      return assetsPrefix ?? ''
    } catch {
      return ''
    }
  })()
  return assetsPrefixPromise
}

async function loadRuntimeDeploymentId(): Promise<string> {
  if (import.meta.hot) return ''
  try {
    const { default: id } = await import('virtual:spiceflow-deployment-id')
    return id ?? ''
  } catch {
    return ''
  }
}
