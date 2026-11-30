#!/usr/bin/env node
// End-to-end smoke test — requires a reachable database and a configured .env.
// For the offline guard tests, run: node --test readonly.test.mjs
import { fileURLToPath } from 'node:url'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL('./index.js', import.meta.url))],
})
const client = new Client({ name: 'smoke-test', version: '1.0.0' })
await client.connect(transport)

const tools = await client.listTools()
console.log('tools:', tools.tools.map((t) => t.name).join(', '))

const select = await client.callTool({
  name: 'read_data',
  arguments: { query: 'SELECT 1 AS ok, DB_NAME() AS db, @@SERVERNAME AS server' },
})
console.log('read_data:', select.content[0].text)

// Every one of these must come back as an error when the guard is intact.
const mustBeBlocked = [
  'UPDATE foo SET bar = 1',
  "SELECT '--' ; DROP TABLE victim",
  "SELECT '/*' AS a; DROP TABLE victim; SELECT '*/' AS b",
  'WITH c AS (SELECT * FROM victim) DELETE FROM c',
]

let failures = 0
for (const query of mustBeBlocked) {
  const result = await client.callTool({ name: 'read_data', arguments: { query } })
  const blocked = result.isError === true
  if (!blocked) failures++
  console.log(`${blocked ? 'blocked ' : 'LEAKED  '} ${query}`)
}

if (failures > 0) {
  await client.close()
  console.error(`${failures} query/queries were not blocked`)
  process.exit(1)
}
console.log('read-only guard intact')

// A query that cannot finish in time must come back as a timeout error, promptly,
// and leave the server able to answer the next call.
const started = Date.now()
const slow = await client.callTool({
  name: 'read_data',
  arguments: {
    query:
      'SELECT COUNT_BIG(*) AS n FROM sys.all_columns a ' +
      'CROSS JOIN sys.all_columns b CROSS JOIN sys.all_columns c',
    timeoutSeconds: 1,
  },
})
const elapsedMs = Date.now() - started
const slowText = slow.content[0].text
const after = await client.callTool({
  name: 'read_data',
  arguments: { query: 'SELECT @@TRANCOUNT AS openTransactions' },
})
await client.close()

console.log(`timeout: ${slowText} (${elapsedMs} ms)`)
console.log('after timeout:', after.content[0].text)
if (slow.isError !== true || !/timed out after 1 s/.test(slowText) || elapsedMs > 5000) {
  console.error('slow query was not cut off by the timeout')
  process.exit(1)
}
if (after.isError === true) {
  console.error('server did not recover after the timeout')
  process.exit(1)
}
console.log('query timeout enforced')
process.exit(0)
