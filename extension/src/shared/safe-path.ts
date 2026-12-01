// Checks for names that come from a page or a server and end up in the engine's file system. The page, the Overleaf
// site and its collaborators aren't trusted with paths: "../", absolute paths and the like could reach another
// project or the TeX tree. Used where requests enter the extension (content script) and again in the engine.

/** Overleaf project ids (24 hex digits on overleaf.com); kept to one plain path segment. */
const PROJECT_ID = /^[A-Za-z0-9_-]{1,64}$/
/** The engine's project key: "<site in hex>-<project id>" (see engineProjectId). */
const ENGINE_PROJECT_ID = /^[A-Za-z0-9_-]{1,1200}$/

export const isSafeProjectId = (id: unknown): id is string => typeof id === 'string' && PROJECT_ID.test(id)
export const isSafeEngineProjectId = (id: unknown): id is string => typeof id === 'string' && ENGINE_PROJECT_ID.test(id)

/** One file or folder name: not empty, not "." or "..", no slash, backslash, NUL or other control character. */
export function isSafeName(name: unknown): name is string {
  return typeof name === 'string' && name.length > 0 && name.length <= 255 && name !== '.' && name !== '..' && !/[/\\\u0000-\u001f\u007f]/.test(name)
}

/** A project-relative path: safe names joined by "/", nothing absolute. */
export function isSafePath(path: unknown): path is string {
  return typeof path === 'string' && path.length <= 4096 && path.split('/').every(isSafeName)
}

/** The engine's key for a project: the site is part of it, so projects of different sites never share files or
 *  saved builds even if their ids are the same. The whole origin (hex), not a hash of it: a short hash could be made
 *  to collide with another site's, and crypto.subtle is missing on plain-http pages. */
export function engineProjectId(origin: string, projectId: string): string {
  const site = [...new TextEncoder().encode(origin)].map(b => b.toString(16).padStart(2, '0')).join('')
  return `${site}-${projectId}`
}

/** https, or plain http only on this computer: anyone on the network path can change what a plain-http server
 *  sends (a package server's files run in every compile; a site's page can talk to the extension). */
export function isSecureUrl(url: unknown): boolean {
  try {
    const u = new URL(String(url))
    return u.protocol === 'https:' || (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname))
  } catch {
    return false
  }
}
