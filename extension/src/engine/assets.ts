// Engine files a build left out of the package (config/firefox.json downloadAssets): the engine host downloads them
// once, checks them against the SHA-256 the build recorded, and keeps them in CacheStorage, where the engine worker
// reads them. Shared by both, so they agree on where a file is kept.

/** One entry of the engine's parts file (busytex/parts.json, written by scripts/build.mjs). */
export interface AssetEntry {
  /** Shipped in gzipped parts, joined when loaded. */
  count?: number
  gzip?: boolean
  /** Not shipped: downloaded from here, in pieces <download>.part0 … (joined, then checked against sha256). */
  download?: string
  pieces?: number
  sha256?: string
  size: number
}

export const ASSET_CACHE = 'olr-engine-assets'

/** CacheStorage needs an http(s) key; the hash in it means a new engine version never finds an old file. */
export const assetCacheKey = (name: string, sha256: string) => `https://localeaf.invalid/busytex/${sha256}/${encodeURIComponent(name)}`

export async function readParts(basePath: string, partsFile: string): Promise<Record<string, AssetEntry>> {
  const res = await fetch(`${basePath}/${partsFile}`).catch(() => null)
  return res?.ok ? res.json() : {}
}
