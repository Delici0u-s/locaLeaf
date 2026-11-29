// Match patterns for an Overleaf site. Plain JS: the build script (manifest host permissions) and the extension
// (content scripts, permission requests) share it. Patterns name no port: Firefox matches neither content scripts
// nor host permissions whose pattern has one (Chromium does), so a site on a non-default port covers every port of
// its host, and the content script checks the exact origin.

/** @param {string} origin @returns {string} e.g. "http://localhost/*" for http://localhost:8090 */
export function hostPattern(origin) {
  const u = new URL(origin)
  return `${u.protocol}//${u.hostname}/*`
}

/** @param {string} origin @returns {string} the site's project pages, e.g. "http://localhost/project/*" */
export function projectPattern(origin) {
  const u = new URL(origin)
  return `${u.protocol}//${u.hostname}/project/*`
}
