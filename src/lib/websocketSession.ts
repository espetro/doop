interface AuthSessionResponse {
  user?: unknown
}

/** true only when a fresh same-origin read confirms the room's 4401: the
 *  session really is missing. A valid answer, a server error or a network
 *  failure says nothing — the socket retry must not become a page reload. */
export const websocketSessionMissing = async (): Promise<boolean> => {
  try {
    const res = await fetch('/api/auth/get-session', { cache: 'no-store', credentials: 'same-origin' })
    if (res.status === 401 || res.status === 403) return true
    if (!res.ok) return false
    const body = (await res.json()) as AuthSessionResponse | null
    return !body?.user
  } catch {
    return false
  }
}
