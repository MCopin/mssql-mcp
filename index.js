#!/usr/bin/env node
import process from 'node:process'

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import sql from 'mssql'
import { z } from 'zod'

import {
  connectionOptions,
  loadConfig,
  parsePositiveInt,
  redactSecrets,
  warnAboutInsecureTransport,
} from './config.js'
import { withDeadline } from './deadline.js'
import { assertReadOnly } from './readonly.js'

let config
try {
  config = loadConfig()
} catch (err) {
  console.error(`[mssql-mcp] ${err.message}`)
  process.exit(1)
}

const READONLY = process.env.MSSQL_MCP_READONLY !== 'false'
const MAX_ROWS_HARD_CAP = 1000
const DEFAULT_MAX_ROWS = 100
const REQUEST_TIMEOUT_MS = parsePositiveInt(
  process.env.MSSQL_MCP_REQUEST_TIMEOUT_MS,
  30000,
)
// Ceiling for the per-call timeoutSeconds of read_data. Never below the default.
const MAX_REQUEST_TIMEOUT_MS = Math.max(
  REQUEST_TIMEOUT_MS,
  parsePositiveInt(process.env.MSSQL_MCP_MAX_REQUEST_TIMEOUT_MS, 300000),
)
const MAX_TIMEOUT_SECONDS = Math.floor(MAX_REQUEST_TIMEOUT_MS / 1000)
const TIMEOUT_HINT_READ_DATA =
  'Narrow the query (add filters or TOP, avoid aggregating or self-joining ' +
  `a whole view) or raise timeoutSeconds (max ${MAX_TIMEOUT_SECONDS}).`
const MAX_POOLS = parsePositiveInt(process.env.MSSQL_MCP_MAX_POOLS, 8)

/** database name -> { entry: ConnectionPool | Promise<ConnectionPool>, lastUsed } */
const pools = new Map()

/**
 * Close the least recently used pool to make room for a new one. Bounding the
 * map matters because the database name is caller-supplied, but refusing the
 * connection outright would strand a session that legitimately roams across
 * more databases than the cap.
 */
async function evictLeastRecentlyUsedPool() {
  let victim = null
  for (const [db, meta] of pools) {
    if (victim === null || meta.lastUsed < pools.get(victim).lastUsed) victim = db
  }
  if (victim === null) return

  const meta = pools.get(victim)
  pools.delete(victim)
  try {
    await (await meta.entry).close()
  } catch {
    // Already closed or never finished connecting; the map entry is gone either way.
  }
}

function assertDatabaseAllowed(db) {
  const { allowedDatabases } = config
  if (allowedDatabases.length === 0) return
  const permitted = allowedDatabases.some(
    (name) => name.toLowerCase() === db.toLowerCase(),
  )
  if (!permitted) {
    throw new Error(
      `Database "${db}" is not in MSSQL_MCP_ALLOWED_DATABASES ` +
        `(${allowedDatabases.join(', ')}).`,
    )
  }
}

async function getPool(database) {
  const db = database ?? config.database
  if (!db) throw new Error('No database specified and DB_CONFIG_DATABASE unset')
  assertDatabaseAllowed(db)

  const existing = pools.get(db)
  if (existing) {
    existing.lastUsed = Date.now()
    return existing.entry
  }
  while (pools.size >= MAX_POOLS) await evictLeastRecentlyUsedPool()

  const pool = new sql.ConnectionPool({
    server: config.host,
    port: config.port,
    database: db,
    user: config.user,
    password: config.password,
    // Deadlines are enforced per call by withDeadline. The driver timeout is
    // only a backstop, set above the ceiling so it never fires first.
    requestTimeout: MAX_REQUEST_TIMEOUT_MS + 5000,
    connectionTimeout: 15000,
    pool: { max: 5, min: 0, idleTimeoutMillis: 30000 },
    options: connectionOptions(config),
  })

  const connecting = pool.connect()
  pools.set(db, { entry: connecting, lastUsed: Date.now() })
  try {
    await connecting
    // A concurrent eviction may have dropped this entry while we connected.
    if (pools.has(db)) pools.set(db, { entry: pool, lastUsed: Date.now() })
    return pool
  } catch (err) {
    pools.delete(db)
    throw err
  }
}

/**
 * Stream rows and cancel once the cap is reached, so an unbounded SELECT never
 * has to be fully materialised in memory before being truncated.
 */
function streamRows(request, query, maxRows) {
  return new Promise((resolve, reject) => {
    const rows = []
    let truncated = false
    let settled = false

    const finish = () => {
      if (settled) return
      settled = true
      resolve({ rowCount: rows.length, truncated, rows })
    }

    request.stream = true

    request.on('row', (row) => {
      if (rows.length < maxRows) {
        rows.push(row)
        return
      }
      if (!truncated) {
        truncated = true
        request.cancel()
      }
    })

    request.on('error', (err) => {
      // Once we have cancelled deliberately, any error is the cancellation.
      if (truncated) return finish()
      if (settled) return
      settled = true
      reject(err)
    })

    request.on('done', finish)

    request.query(query).catch((err) => {
      if (truncated) return finish()
      if (settled) return
      settled = true
      reject(err)
    })
  })
}

/**
 * In read-only mode every query runs inside a transaction that is always rolled
 * back, so a statement that slips past assertReadOnly still cannot persist.
 */
async function runUserQuery(pool, query, maxRows, deadline) {
  if (!READONLY) {
    return streamRows(deadline.track(pool.request()), query, maxRows)
  }

  const transaction = new sql.Transaction(pool)
  await transaction.begin()
  try {
    deadline.assertActive()
    const request = deadline.track(new sql.Request(transaction))
    return await streamRows(request, query, maxRows)
  } finally {
    try {
      await transaction.rollback()
    } catch {
      // The server aborts the transaction itself on some errors; nothing to undo.
    }
  }
}

/**
 * Catalog lookups behind the metadata tools: same deadline as user queries,
 * at the default duration, so a blocked or slow catalog read cannot hang a call.
 */
function runCatalogQuery(request, query) {
  return withDeadline(REQUEST_TIMEOUT_MS, (deadline) =>
    deadline.track(request).query(query),
  )
}

function formatResult(recordset, maxRows) {
  if (!recordset) return { rowCount: 0, truncated: false, rows: [] }
  return {
    rowCount: recordset.length,
    truncated: recordset.length > maxRows,
    rows: recordset.slice(0, maxRows),
  }
}

function ok(payload) {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 1) }] }
}

function fail(err) {
  return {
    isError: true,
    content: [
      { type: 'text', text: `Error: ${redactSecrets(err.message, config)}` },
    ],
  }
}

const server = new McpServer({ name: 'mssql-mcp', version: '1.1.0' })

const databaseParam = z
  .string()
  .optional()
  .describe(`Target database name (default: ${config.database ?? 'unset'})`)

server.registerTool(
  'read_data',
  {
    title: 'Run SQL query',
    description:
      'Execute an ad hoc T-SQL query and return rows as JSON. ' +
      (READONLY
        ? 'Read-only mode: a single SELECT/WITH statement is accepted, and it runs in a transaction that is always rolled back.'
        : 'Write mode: any statement is accepted.') +
      ' Table-valued functions can be queried with SELECT * FROM schema.F_NAME(args).' +
      ` A query still running after ${REQUEST_TIMEOUT_MS / 1000} s is cancelled and reported as timed out; adjust with timeoutSeconds.`,
    inputSchema: {
      query: z.string().describe('T-SQL query to execute'),
      database: databaseParam,
      maxRows: z
        .number()
        .int()
        .min(1)
        .max(MAX_ROWS_HARD_CAP)
        .optional()
        .describe(`Maximum rows returned (default ${DEFAULT_MAX_ROWS})`),
      timeoutSeconds: z
        .number()
        .int()
        .min(1)
        .max(MAX_TIMEOUT_SECONDS)
        .optional()
        .describe(
          `Seconds before the query is cancelled (default ${REQUEST_TIMEOUT_MS / 1000}, max ${MAX_TIMEOUT_SECONDS})`,
        ),
    },
  },
  async ({ query, database, maxRows, timeoutSeconds }) => {
    try {
      assertReadOnly(query)
      const timeoutMs = timeoutSeconds ? timeoutSeconds * 1000 : REQUEST_TIMEOUT_MS
      const rows = await withDeadline(
        timeoutMs,
        async (deadline) => {
          const pool = await getPool(database)
          deadline.assertActive()
          return runUserQuery(pool, query, maxRows ?? DEFAULT_MAX_ROWS, deadline)
        },
        TIMEOUT_HINT_READ_DATA,
      )
      return ok(rows)
    } catch (err) {
      return fail(err)
    }
  },
)

server.registerTool(
  'list_objects',
  {
    title: 'List database objects',
    description:
      'List tables, views, stored procedures or functions, optionally filtered by a name pattern (SQL LIKE syntax, e.g. %ORDER%).',
    inputSchema: {
      type: z
        .enum(['table', 'view', 'procedure', 'function', 'all'])
        .optional()
        .describe('Object type filter (default: all)'),
      pattern: z
        .string()
        .optional()
        .describe('LIKE pattern applied to the object name'),
      database: databaseParam,
    },
  },
  async ({ type, pattern, database }) => {
    const typeCodes = {
      table: ['U'],
      view: ['V'],
      procedure: ['P'],
      function: ['FN', 'IF', 'TF'],
    }
    try {
      const request = (await getPool(database)).request()
      let query = `
        SELECT s.name AS [schema], o.name, o.type_desc AS type
        FROM sys.objects o
        JOIN sys.schemas s ON s.schema_id = o.schema_id
        WHERE o.type IN ('U','V','P','FN','IF','TF')`
      if (type && type !== 'all') {
        // Safe to interpolate: `type` is constrained by the zod enum above.
        query += ` AND o.type IN (${typeCodes[type].map((t) => `'${t}'`).join(',')})`
      }
      if (pattern) {
        request.input('pattern', sql.NVarChar, pattern)
        query += ' AND o.name LIKE @pattern'
      }
      query += ' ORDER BY s.name, o.name'
      const result = await runCatalogQuery(request, query)
      return ok(formatResult(result.recordset, MAX_ROWS_HARD_CAP))
    } catch (err) {
      return fail(err)
    }
  },
)

server.registerTool(
  'describe_object',
  {
    title: 'Describe object',
    description:
      'Describe the columns of a table/view/table function and the parameters of a procedure/function. Name can be schema-qualified (e.g. dbo.GetOrderTotals).',
    inputSchema: {
      name: z.string().describe('Object name, optionally schema-qualified'),
      database: databaseParam,
    },
  },
  async ({ name, database }) => {
    try {
      const request = (await getPool(database)).request()
      request.input('name', sql.NVarChar, name)
      const result = await runCatalogQuery(request, `
        DECLARE @id int = OBJECT_ID(@name)
        SELECT c.name, t.name AS type, c.max_length, c.precision, c.scale, c.is_nullable
        FROM sys.columns c
        JOIN sys.types t ON t.user_type_id = c.user_type_id
        WHERE c.object_id = @id
        ORDER BY c.column_id
        SELECT p.name, t.name AS type, p.max_length, p.is_output
        FROM sys.parameters p
        JOIN sys.types t ON t.user_type_id = p.user_type_id
        WHERE p.object_id = @id
        ORDER BY p.parameter_id`)
      const [columns, parameters] = result.recordsets
      if (!columns.length && !parameters.length) {
        throw new Error(`Object not found or has no columns/parameters: ${name}`)
      }
      return ok({ columns, parameters })
    } catch (err) {
      return fail(err)
    }
  },
)

server.registerTool(
  'get_definition',
  {
    title: 'Get object T-SQL source',
    description:
      'Return the T-SQL source code of a view, stored procedure, function or trigger (via OBJECT_DEFINITION). Name can be schema-qualified.',
    inputSchema: {
      name: z.string().describe('Object name, optionally schema-qualified'),
      database: databaseParam,
    },
  },
  async ({ name, database }) => {
    try {
      const request = (await getPool(database)).request()
      request.input('name', sql.NVarChar, name)
      const result = await runCatalogQuery(
        request,
        'SELECT OBJECT_DEFINITION(OBJECT_ID(@name)) AS definition',
      )
      const definition = result.recordset[0]?.definition
      if (!definition) {
        throw new Error(
          `No definition found for ${name} (object missing, encrypted, or not a module)`,
        )
      }
      return { content: [{ type: 'text', text: definition }] }
    } catch (err) {
      return fail(err)
    }
  },
)

server.registerTool(
  'list_databases',
  {
    title: 'List databases',
    description: 'List databases available on the server.',
    inputSchema: {},
  },
  async () => {
    try {
      const result = await runCatalogQuery(
        (await getPool()).request(),
        'SELECT name, state_desc FROM sys.databases ORDER BY name',
      )
      const rows =
        config.allowedDatabases.length > 0
          ? result.recordset.filter((row) =>
              config.allowedDatabases.some(
                (name) => name.toLowerCase() === row.name.toLowerCase(),
              ),
            )
          : result.recordset
      return ok(formatResult(rows, MAX_ROWS_HARD_CAP))
    } catch (err) {
      return fail(err)
    }
  },
)

async function shutdown() {
  await Promise.allSettled(
    [...pools.values()].map(async (meta) => (await meta.entry).close()),
  )
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

const transport = new StdioServerTransport()
await server.connect(transport)

warnAboutInsecureTransport(config)
console.error(
  `[mssql-mcp] ready — server=${config.host}:${config.port} ` +
    `db=${config.database} readonly=${READONLY} ` +
    `encrypt=${config.encrypt} validateCert=${!config.trustServerCertificate}`,
)
