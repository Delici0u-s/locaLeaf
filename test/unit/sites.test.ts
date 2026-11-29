import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isEnabled, scriptMatches } from '../../extension/src/shared/sites'

test('match patterns name no port (Firefox ignores patterns with one) and no duplicates', () => {
  assert.deepEqual(scriptMatches(['http://localhost:8090', 'http://localhost:3000', 'https://www.overleaf.com']), ['http://localhost/project/*', 'https://www.overleaf.com/project/*'])
  assert.deepEqual(scriptMatches([]), [])
})

test('enabled means the exact origin, port included, or a built-in site', () => {
  assert.equal(isEnabled('http://localhost:8090', ['http://localhost:8090']), true)
  assert.equal(isEnabled('http://localhost:3000', ['http://localhost:8090']), false)
  assert.equal(isEnabled('https://builtin.example', []), true)
  assert.equal(isEnabled('http://builtin.example', []), false)
})

import { hostPermissions } from '../../extension/src/shared/sites'

test('host permissions name no port either (Firefox ignores them otherwise)', () => {
  assert.deepEqual(hostPermissions(['http://localhost:8090', 'https://ftp.fau.de']), ['http://localhost/*', 'https://ftp.fau.de/*'])
})
