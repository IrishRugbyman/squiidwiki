const BASE = '/api/v1'

export class ApiError extends Error {
  status: number
  code?: string
  /** The whole error body: an `ApiError` from the backend carries extras
   *  beside `code` (`existing_id` on a duplicate source, `counts` on a refused
   *  delete). */
  body: Record<string, unknown> | null
  constructor(status: number, message: string, code?: string, body?: Record<string, unknown> | null) {
    super(message)
    this.status = status
    this.code = code
    this.body = body ?? null
  }
}

async function parseError(res: Response): Promise<ApiError> {
  return buildApiError(res.status, res.statusText, await res.json().catch(() => null))
}

/** The `ApiError` for a failed response, from its status and already-parsed body.
 *  Shared by `fetch` and by the XHR upload in `lib/depot.ts`. */
export function buildApiError(status: number, statusText: string, body: unknown): ApiError {
  let message: string = statusText
  let code: string | undefined
  if (body && typeof body === 'object') {
    const rec = body as Record<string, unknown>
    if (typeof rec.detail === 'string') message = rec.detail
    else if (Array.isArray(rec.detail) && rec.detail.length > 0) {
      const first = rec.detail[0] as Record<string, unknown>
      if (typeof first?.msg === 'string') message = first.msg
    }
    if (typeof rec.code === 'string') code = rec.code
  }
  return new ApiError(
    status, message, code,
    body && typeof body === 'object' ? (body as Record<string, unknown>) : null,
  )
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = localStorage.getItem('access_token')
  const isFormData = typeof FormData !== 'undefined' && init.body instanceof FormData
  // Browser sets Content-Type (with multipart boundary) automatically for FormData;
  // setting it manually breaks the upload.
  const headers: Record<string, string> = {
    ...(isFormData ? {} : { 'Content-Type': 'application/json' }),
    ...(init.headers as Record<string, string>),
  }
  if (token) headers['Authorization'] = `Bearer ${token}`

  const res = await fetch(`${BASE}${path}`, { ...init, headers, credentials: 'include' })

  if (res.status === 401) {
    const refreshed = await tryRefresh()
    if (refreshed) {
      headers['Authorization'] = `Bearer ${localStorage.getItem('access_token')}`
      const retry = await fetch(`${BASE}${path}`, { ...init, headers, credentials: 'include' })
      if (!retry.ok) throw await parseError(retry)
      if (retry.status === 204) return undefined as T
      return retry.json() as Promise<T>
    }
    throw new ApiError(401, 'Session expired. Please sign in again.', 'unauthorized')
  }

  if (!res.ok) throw await parseError(res)
  if (res.status === 204) return undefined as T
  return res.json() as Promise<T>
}

// The app fires many queries in parallel, so an expired access token 401s all of them
// at once. Refresh rotates and revokes the old token server-side, so letting each caller
// POST /auth/refresh means the first one wins and every other one presents a
// just-revoked token, 401s, and wipes the session. Share one in-flight call instead.
let refreshInFlight: Promise<boolean> | null = null

export function tryRefresh(): Promise<boolean> {
  if (!refreshInFlight) {
    refreshInFlight = (async () => {
      const res = await fetch(`${BASE}/auth/refresh`, { method: 'POST', credentials: 'include' })
      if (!res.ok) {
        localStorage.removeItem('access_token')
        return false
      }
      const data = await res.json() as { access_token: string }
      localStorage.setItem('access_token', data.access_token)
      return true
    })().finally(() => {
      refreshInFlight = null
    })
  }
  return refreshInFlight
}

export const api = {
  get: <T>(path: string) => request<T>(path),
  post: <T>(path: string, body?: unknown) =>
    request<T>(path, { method: 'POST', body: body !== undefined ? JSON.stringify(body) : undefined }),
  postFormData: <T>(path: string, body: FormData) =>
    request<T>(path, { method: 'POST', body }),
  patch: <T>(path: string, body?: unknown) =>
    request<T>(path, { method: 'PATCH', body: body !== undefined ? JSON.stringify(body) : undefined }),
  put: <T>(path: string, body?: unknown) =>
    request<T>(path, { method: 'PUT', body: body !== undefined ? JSON.stringify(body) : undefined }),
  delete: <T>(path: string) => request<T>(path, { method: 'DELETE' }),
}
