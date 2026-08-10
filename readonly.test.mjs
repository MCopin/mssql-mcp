#!/usr/bin/env node
// Regression tests for the read-only guard. Runs offline — no database needed.
//   node --test readonly.test.mjs
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { assertReadOnly, sqlSkeleton } from './readonly.js'

const ALLOWED = [
  'SELECT 1',
  'SELECT * FROM dbo.Orders WHERE name = 1',
  "SELECT * FROM dbo.Orders WHERE note = 'contains -- dashes'",
  "SELECT '/* not a comment */' AS a",
  'SELECT * FROM dbo.F_Totals(1, 2)',
  'WITH c AS (SELECT 1 AS x) SELECT x FROM c',
  'SELECT [weird ; name] FROM [dbo].[Orders]',
  'SELECT 1 -- trailing comment',
  'SELECT /* inline /* nested */ still a comment */ 1',
  'SELECT 1;',
]

// Each of these bypassed the original regex-based guard.
const BLOCKED = [
  ['plain write', 'UPDATE foo SET bar = 1'],
  ['stacked statements', 'SELECT 1; DROP TABLE t'],
  ['comment marker inside a string', "SELECT '--' ; DROP TABLE victim"],
  [
    'block comment markers inside strings',
    "SELECT '/*' AS a; DROP TABLE victim; SELECT '*/' AS b",
  ],
  ['CTE followed by DELETE', 'WITH c AS (SELECT * FROM victim) DELETE FROM c'],
  [
    'CTE followed by INSERT',
    'WITH c AS (SELECT 1 x) INSERT INTO victim SELECT x FROM c',
  ],
  ['CTE followed by UPDATE', 'WITH c AS (SELECT * FROM v) UPDATE c SET x = 1'],
  ['CTE followed by MERGE', 'WITH c AS (SELECT 1 x) MERGE victim USING c ON 1=1'],
  ['OPENQUERY pass-through', "SELECT * FROM OPENQUERY(l, 'DELETE FROM victim')"],
  ['OPENROWSET file read', "SELECT * FROM OPENROWSET(BULK '/etc/passwd', SINGLE_CLOB) x"],
  ['SELECT INTO materialisation', 'SELECT * INTO copied FROM victim'],
  ['procedure execution', 'SELECT 1; EXEC xp_cmdshell "whoami"'],
  ['session state change', 'SET NOCOUNT ON'],
  ['denial of service', 'WAITFOR DELAY "23:59:59"'],
  ['unterminated string', "SELECT 'oops"],
]

test('legitimate read queries are accepted', () => {
  for (const query of ALLOWED) {
    assert.doesNotThrow(() => assertReadOnly(query), `should allow: ${query}`)
  }
})

test('write paths and guard bypasses are rejected', () => {
  for (const [label, query] of BLOCKED) {
    assert.throws(() => assertReadOnly(query), `should block ${label}: ${query}`)
  }
})

test('skeleton neutralises strings, identifiers and comments', () => {
  assert.equal(sqlSkeleton("SELECT '--'").includes('--'), false)
  assert.equal(sqlSkeleton("SELECT '/*'").includes('/*'), false)
  assert.equal(sqlSkeleton('SELECT [a;b]').includes(';'), false)
  assert.equal(sqlSkeleton("SELECT 'it''s'").includes('SELECT'), true)
  // Escaped closing bracket must not end the identifier early.
  assert.equal(sqlSkeleton('SELECT [a]]b;c]').includes(';'), false)
})
