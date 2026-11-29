// The Overleaf sites LocaLeaf runs on: the ones enabled in the popup (storage "origins") plus the ones built in
// (localeaf.local.json / LOCALEAF_SITES, granted in the manifest at build time).

import { hostPattern, projectPattern } from './patterns.mjs'

/** Built-in sites (origins), set at build time. */
export const BUILTIN_SITES: string[] = __BUILTIN_SITES__

/** Content-script match patterns for these origins: their project pages (without the port, see patterns.mjs; the
 *  content script checks the exact origin with isEnabled). */
export function scriptMatches(origins: string[]): string[] {
  return [...new Set(origins.map(projectPattern))]
}

/** Host permissions for these origins (without the port, see patterns.mjs). */
export function hostPermissions(origins: string[]): string[] {
  return [...new Set(origins.map(hostPattern))]
}

/** LocaLeaf is on for this exact origin (scheme, host and port). */
export function isEnabled(origin: string, enabledOrigins: string[]): boolean {
  return enabledOrigins.includes(origin) || BUILTIN_SITES.includes(origin)
}
