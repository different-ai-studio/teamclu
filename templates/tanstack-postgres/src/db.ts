import postgres from 'postgres'

// Per-app Postgres connection. The role behind DATABASE_URL has a pinned
// search_path to this app's own schema, so unqualified table names resolve
// there. DATABASE_URL is server-only (never VITE_-prefixed) — FC injects it as
// an environment variable on the function.
const connectionString = process.env.DATABASE_URL

if (!connectionString) {
  // Fail loud on boot rather than producing confusing query errors later.
  throw new Error('DATABASE_URL is not set')
}

// Pooled client. On a warm FC instance the pool survives across requests.
export const sql = postgres(connectionString, {
  max: 5,
  idle_timeout: 20,
  connect_timeout: 10,
})
