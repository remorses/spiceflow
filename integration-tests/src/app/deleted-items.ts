// In-memory store for the "action deletes the page it redirects away from" e2e test.
export const deletedItemIds = new Set<string>();
export const itemLoaderRuns = new Map<string, number>();
