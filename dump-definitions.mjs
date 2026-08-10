#!/usr/bin/env node
// Dump the T-SQL source of every module (procs, views, functions, triggers)
// of the target database to <out-dir>/<SCHEMA>.<NAME>.sql
// Reuses the mssql MCP credentials (DB_CONFIG_* variables).
// Requires: GRANT VIEW DEFINITION TO <user> on the target database

import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'

import sql from 'mssql'

import {
  connectionOptions,
  loadConfig,
  parsePositiveInt,
  redactSecrets,
  warnAboutInsecureTransport,
} from './config.js'

const OUT_DIR = path.resolve(process.argv[2] ?? './sql-definitions')
const REQUEST_TIMEOUT_MS = parsePositiveInt(
  process.env.MSSQL_MCP_REQUEST_TIMEOUT_MS,
  120000,
)

let config
try {
  config = loadConfig()
} catch (err) {
  console.error(err.message)
  process.exit(1)
}

if (!config.database) {
  console.error(`DB_CONFIG_DATABASE is required (env file: ${config.envFile})`)
  process.exit(1)
}

/**
 * Object names come from the database, and SQL Server allows `/`, `\` and `..`
 * inside bracketed identifiers — so they are untrusted input for a file path.
 */
function safeOutputPath(schemaName, objectName) {
  const cleaned = `${schemaName}.${objectName}.sql`.replace(
    /[^A-Za-z0-9._-]/g,
    '_',
  )
  const file = path.resolve(OUT_DIR, cleaned)
  if (file !== OUT_DIR && !file.startsWith(OUT_DIR + path.sep)) {
    throw new Error(`Refusing to write outside ${OUT_DIR}: ${schemaName}.${objectName}`)
  }
  return file
}

warnAboutInsecureTransport(config)

let pool
try {
  pool = await sql.connect({
    server: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    password: config.password,
    requestTimeout: REQUEST_TIMEOUT_MS,
    options: connectionOptions(config),
  })
} catch (err) {
  console.error(`Connection failed: ${redactSecrets(err.message, config)}`)
  process.exit(1)
}

const { recordset } = await pool.request().query(`
  SELECT s.name AS schema_name, o.name AS object_name, o.type_desc, m.definition
  FROM sys.sql_modules m
  JOIN sys.objects o ON o.object_id = m.object_id
  JOIN sys.schemas s ON s.schema_id = o.schema_id
  WHERE o.is_ms_shipped = 0
  ORDER BY s.name, o.name
`)

fs.mkdirSync(OUT_DIR, { recursive: true })

let written = 0
const nullDefs = []
const skipped = []
const collisions = []
const byType = {}
const usedPaths = new Map()

for (const row of recordset) {
  const { schema_name, object_name, type_desc, definition } = row
  const label = `${schema_name}.${object_name}`

  if (definition == null) {
    nullDefs.push(label)
    continue
  }

  let file
  try {
    file = safeOutputPath(schema_name, object_name)
  } catch (err) {
    skipped.push(`${label}: ${err.message}`)
    continue
  }

  // Sanitising can map two distinct object names onto the same file.
  if (usedPaths.has(file)) {
    collisions.push(`${label} (would overwrite ${usedPaths.get(file)})`)
    continue
  }
  usedPaths.set(file, label)

  fs.writeFileSync(file, definition.trimStart().replace(/\s*$/, '\n'))
  byType[type_desc] = (byType[type_desc] ?? 0) + 1
  written++
}

console.log(`Wrote ${written} files to ${OUT_DIR}`)
for (const [type, count] of Object.entries(byType).sort()) {
  console.log(`  ${type}: ${count}`)
}
if (nullDefs.length > 0) {
  console.log(`NULL definitions (permissions/encrypted): ${nullDefs.length}`)
  for (const name of nullDefs) console.log(`  ${name}`)
}
if (collisions.length > 0) {
  console.log(`Skipped, sanitised name collision: ${collisions.length}`)
  for (const name of collisions) console.log(`  ${name}`)
}
if (skipped.length > 0) {
  console.log(`Skipped, unsafe object name: ${skipped.length}`)
  for (const name of skipped) console.log(`  ${name}`)
}

await pool.close()
