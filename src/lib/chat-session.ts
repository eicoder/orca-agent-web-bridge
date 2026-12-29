// Shared Orca chat session id normalization and validation (no Node dependencies; reusable in the panel).
export function bareSessionId(value: string): string {
  return value.trim().replace(/^orca_session_id:/i, '')
}

export function validSessionId(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const bare = bareSessionId(value)
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(bare)) return null
  return bare
}
