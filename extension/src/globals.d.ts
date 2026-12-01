/** True only in test builds (OLR_TEST_HOOKS=1): enables hooks that simulate failures. */
declare const __TEST_HOOKS__: boolean
/** Setting defaults replaced at build time (test builds only; see scripts/build.mjs). */
declare const __SETTINGS_OVERRIDES__: Record<string, unknown>
/** Built-in sites (origins) from localeaf.local.json / LOCALEAF_SITES (see scripts/build.mjs). */
declare const __BUILTIN_SITES__: string[]
/** Hosts the engine downloads its left-out files from (config/firefox.json downloadAssets); empty when none. */
declare const __ASSET_HOSTS__: string[]
