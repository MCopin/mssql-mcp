#!/usr/bin/env node
// Offline tests for error redaction. Run: node --test config.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { parsePositiveInt, redactSecrets } from './config.js'

const config = {
  host: 'sqlhost.example.com',
  user: 'reporting_user',
  password: 'p@ssw0rd!',
}

test('credentials and hostnames are stripped from driver errors', () => {
  const message =
    'Failed to connect to sqlhost.example.com:1433 - login failed for ' +
    'reporting_user using p@ssw0rd!'
  const redacted = redactSecrets(message, config)
  for (const secret of Object.values(config)) {
    assert.equal(redacted.includes(secret), false, `leaked: ${secret}`)
  }
})

test('redaction is case-insensitive and covers the bare host label', () => {
  // The DNS resolver lowercases the name and reports only the failing label.
  const message = 'getaddrinfo ENOTFOUND sqlhost'
  assert.equal(redactSecrets(message, config).includes('sqlhost'), false)
  assert.equal(
    redactSecrets('connect to SQLHOST.EXAMPLE.COM', config).includes('SQLHOST'),
    false,
  )
})

test('short values are left alone to avoid mangling messages', () => {
  const shortUser = { host: 'h', user: 'sa', password: 'x' }
  assert.equal(redactSecrets('sa cannot connect', shortUser), 'sa cannot connect')
})

test('parsePositiveInt rejects junk and non-positive values', () => {
  assert.equal(parsePositiveInt('5000', 100), 5000)
  assert.equal(parsePositiveInt('not-a-number', 100), 100)
  assert.equal(parsePositiveInt('0', 100), 100)
  assert.equal(parsePositiveInt('-1', 100), 100)
  assert.equal(parsePositiveInt(undefined, 100), 100)
})
