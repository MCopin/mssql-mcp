import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import dotenv from 'dotenv'

const HERE = path.dirname(fileURLToPath(import.meta.url))

export function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(value ?? '', 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

/**
 * Resolve the .env file next to this module rather than relative to the
 * process CWD: an MCP server is spawned from an arbitrary directory, so a
 * CWD-relative default would silently pick up an unrelated .env.
 */
export function loadConfig() {
  const envFile = path.resolve(
    process.env.MSSQL_MCP_ENV_FILE ?? path.join(HERE, '.env'),
  )
  if (fs.existsSync(envFile)) dotenv.config({ path: envFile })

  const {
    DB_CONFIG_HOST,
    DB_CONFIG_PORT,
    DB_CONFIG_DATABASE,
    DB_CONFIG_USER,
    DB_CONFIG_PASSWORD,
    DB_CONFIG_ENCRYPT,
    DB_CONFIG_TRUST_SERVER_CERTIFICATE,
  } = process.env

  const missing = [
    ['DB_CONFIG_HOST', DB_CONFIG_HOST],
    ['DB_CONFIG_USER', DB_CONFIG_USER],
    ['DB_CONFIG_PASSWORD', DB_CONFIG_PASSWORD],
  ]
    .filter(([, value]) => !value)
    .map(([name]) => name)

  if (missing.length > 0) {
    throw new Error(
      `Missing ${missing.join('/')} (env file: ${envFile}). ` +
        'See .env.example for the expected variables.',
    )
  }

  const encrypt = DB_CONFIG_ENCRYPT !== 'false'
  const trustServerCertificate = DB_CONFIG_TRUST_SERVER_CERTIFICATE === 'true'

  const allowedDatabases = (process.env.MSSQL_MCP_ALLOWED_DATABASES ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter(Boolean)

  return {
    envFile,
    host: DB_CONFIG_HOST,
    port: parsePositiveInt(DB_CONFIG_PORT, 1433),
    database: DB_CONFIG_DATABASE,
    user: DB_CONFIG_USER,
    password: DB_CONFIG_PASSWORD,
    encrypt,
    trustServerCertificate,
    allowedDatabases,
  }
}

/** Warn once about settings that weaken transport security. */
export function warnAboutInsecureTransport(config, log = console.error) {
  if (!config.encrypt) {
    log(
      '[mssql-mcp] WARNING: DB_CONFIG_ENCRYPT=false — credentials and query ' +
        'results travel in cleartext.',
    )
  } else if (config.trustServerCertificate) {
    log(
      '[mssql-mcp] WARNING: DB_CONFIG_TRUST_SERVER_CERTIFICATE=true — the ' +
        'server certificate is not validated, so the connection is encrypted ' +
        'but not authenticated (vulnerable to interception).',
    )
  }
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Strip credentials and host details out of driver error messages. Matching is
 * case-insensitive, and the bare first DNS label is redacted too: the resolver
 * lowercases hostnames and reports only the label it failed to resolve.
 */
export function redactSecrets(message, config) {
  let out = String(message ?? 'unknown error')
  const secrets = [config.password, config.user, config.host]
  if (config.host?.includes('.')) secrets.push(config.host.split('.')[0])

  for (const secret of secrets) {
    if (!secret || secret.length <= 2) continue
    out = out.replace(new RegExp(escapeRegExp(secret), 'gi'), '[redacted]')
  }
  return out
}

export function connectionOptions(config) {
  return {
    encrypt: config.encrypt,
    trustServerCertificate: config.trustServerCertificate,
    useUTC: false,
  }
}
