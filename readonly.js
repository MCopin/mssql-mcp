/**
 * Read-only enforcement for ad hoc T-SQL.
 *
 * This is a defence-in-depth layer, NOT the primary control. The primary
 * control must be a SQL login restricted to db_datareader: no client-side
 * parser can be trusted to fully model T-SQL. On top of this check, read-only
 * queries are executed inside a transaction that is always rolled back.
 */

/** Statement keywords that must never appear in a read-only query. */
const FORBIDDEN_KEYWORDS = new Set([
  // DML / DDL
  'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'TRUNCATE',
  'CREATE', 'ALTER', 'DROP', 'RENAME',
  // SELECT ... INTO materialises a new table
  'INTO',
  // Procedural execution and session state
  'EXEC', 'EXECUTE', 'DECLARE', 'SET', 'USE', 'GO',
  'BEGIN', 'COMMIT', 'ROLLBACK', 'SAVE', 'WAITFOR', 'KILL', 'DBCC',
  // Permissions and server administration
  'GRANT', 'REVOKE', 'DENY', 'BACKUP', 'RESTORE', 'SHUTDOWN', 'RECONFIGURE',
  // Pass-through / out-of-band data access
  'OPENQUERY', 'OPENROWSET', 'OPENDATASOURCE', 'OPENXML', 'BULK',
])

/**
 * Rewrite a query so that string literals, quoted identifiers and comments are
 * replaced by inert placeholders, leaving only executable syntax.
 *
 * Keyword matching on the raw text is unsound: a `--` or `/*` inside a string
 * literal makes a regex-based comment stripper swallow the rest of the
 * statement, so the check sees a bare SELECT while the server executes the
 * whole thing.
 */
export function sqlSkeleton(query) {
  const source = String(query)
  let out = ''
  let i = 0

  while (i < source.length) {
    const char = source[i]
    const next = source[i + 1]

    if (char === '-' && next === '-') {
      i += 2
      while (i < source.length && source[i] !== '\n') i++
      out += ' '
      continue
    }

    if (char === '/' && next === '*') {
      // T-SQL block comments nest, so track depth instead of matching lazily.
      let depth = 1
      i += 2
      while (i < source.length && depth > 0) {
        if (source[i] === '/' && source[i + 1] === '*') {
          depth++
          i += 2
        } else if (source[i] === '*' && source[i + 1] === '/') {
          depth--
          i += 2
        } else {
          i++
        }
      }
      if (depth > 0) throw new Error('Unterminated block comment in query')
      out += ' '
      continue
    }

    if (char === "'" || char === '"' || char === '[') {
      const closer = char === '[' ? ']' : char
      const label = char === "'" ? "''" : ' _quoted_ '
      i++
      for (;;) {
        if (i >= source.length) {
          throw new Error('Unterminated string literal or quoted identifier')
        }
        if (source[i] === closer) {
          // A doubled closer is an escaped closer, not the end of the token.
          if (source[i + 1] === closer) {
            i += 2
            continue
          }
          i++
          break
        }
        i++
      }
      out += label
      continue
    }

    out += char
    i++
  }

  return out
}

export function splitStatements(skeleton) {
  return skeleton
    .split(';')
    .map((statement) => statement.trim())
    .filter(Boolean)
}

export function assertReadOnly(query) {
  const skeleton = sqlSkeleton(query)
  const statements = splitStatements(skeleton)

  if (statements.length === 0) throw new Error('Empty query')
  if (statements.length > 1) {
    throw new Error(
      'Read-only mode: only a single statement is allowed (found ' +
        `${statements.length}). Start the server with MSSQL_MCP_READONLY=false ` +
        'to allow arbitrary statements.',
    )
  }

  const words = statements[0].toUpperCase().match(/[A-Z_][A-Z0-9_$#@]*/g) ?? []
  const first = words[0]

  if (first !== 'SELECT' && first !== 'WITH') {
    throw new Error(
      `Read-only mode: only SELECT/WITH statements are allowed (got "${first ?? 'nothing'}"). ` +
        'Start the server with MSSQL_MCP_READONLY=false to allow writes.',
    )
  }

  // A CTE may legally be followed by DELETE/INSERT/UPDATE/MERGE, so checking
  // only the leading keyword is not enough.
  for (const word of words) {
    if (FORBIDDEN_KEYWORDS.has(word)) {
      throw new Error(
        `Read-only mode: keyword "${word}" is not allowed. ` +
          'Start the server with MSSQL_MCP_READONLY=false to allow writes.',
      )
    }
  }
}
