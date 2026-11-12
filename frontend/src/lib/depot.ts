import { ApiError, buildApiError, tryRefresh } from '@/lib/api'
import type { UUID } from '@/lib/types'

/** What the drop box accepts. Mirrors `KIND_BY_EXT` and the size limits in
 *  `backend/app/routers/depot.py`, which is the authority: this only spares a
 *  round trip for a file the server would refuse.
 *
 *  A request is capped at 100 MB by Cloudflare, which sits in front of the wiki
 *  (measured: 90 MB through, 120 MB refused with Cloudflare's own 413). So 90 MiB
 *  is both the largest file and the largest request, and a bigger selection goes
 *  up as several requests (`planRequests`). */
export const DEPOT_MAX_FILES = 20
export const DEPOT_MAX_FILE_BYTES = 90 * 1024 * 1024
export const DEPOT_MAX_REQUEST_BYTES = 90 * 1024 * 1024

const IMAGE_EXT = ['.jpg', '.jpeg', '.png', '.webp', '.gif', '.heic', '.heif', '.tif', '.tiff']
const VIDEO_EXT = ['.mp4', '.mov', '.m4v', '.webm']

export const DEPOT_ACCEPT: Record<string, string[]> = {
  'image/*': IMAGE_EXT,
  'application/pdf': ['.pdf'],
  'video/*': VIDEO_EXT,
}

export type DepotTargetKind = 'member' | 'set' | 'incident'

export interface DepotTarget {
  kind: DepotTargetKind
  id: UUID
}

export interface DepotResult {
  ok: boolean
  batch: string
  files: number
  bytes: number
}

export type DepotFileKind = 'image' | 'pdf' | 'video'

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot < 0 ? '' : name.slice(dot).toLowerCase()
}

/** The kind of a file by extension, or null when the drop box refuses it. */
export function depotKind(name: string): DepotFileKind | null {
  const ext = extensionOf(name)
  if (IMAGE_EXT.includes(ext)) return 'image'
  if (ext === '.pdf') return 'pdf'
  if (VIDEO_EXT.includes(ext)) return 'video'
  return null
}

/** Why a file cannot be sent, or null when it can. */
export function depotFileProblem(file: File): string | null {
  if (!depotKind(file.name)) return 'format not accepted (images, PDF or video)'
  if (file.size === 0) return 'empty file'
  if (file.size > DEPOT_MAX_FILE_BYTES) {
    return `over ${DEPOT_MAX_FILE_BYTES / (1024 * 1024)} MB, the most one upload can carry (copy it to the server instead)`
  }
  return null
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`
  return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GB`
}

export interface DepotUpload {
  universeId: UUID
  files: File[]
  note: string
  target?: DepotTarget | null
}

function send(
  input: DepotUpload,
  token: string | null,
  onProgress?: (fraction: number) => void,
): Promise<{ status: number; statusText: string; body: unknown }> {
  const fd = new FormData()
  fd.append('universe_id', input.universeId)
  if (input.note.trim()) fd.append('note', input.note.trim())
  if (input.target) fd.append(`${input.target.kind}_id`, input.target.id)
  for (const f of input.files) fd.append('files', f, f.name)

  return new Promise((resolve, reject) => {
    // XMLHttpRequest, not fetch: fetch cannot report how much of a request body
    // has gone up, and a 200 MB video needs a progress bar.
    const xhr = new XMLHttpRequest()
    xhr.open('POST', '/api/v1/depot')
    xhr.withCredentials = true
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`)
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total)
    }
    xhr.onerror = () => reject(new ApiError(0, 'Network error: the upload did not go through'))
    xhr.onabort = () => reject(new ApiError(0, 'Upload cancelled'))
    xhr.onload = () => {
      let body: unknown = null
      try {
        body = JSON.parse(xhr.responseText)
      } catch {
        // nginx's own 413 page is HTML, not JSON: the status carries the news.
      }
      resolve({ status: xhr.status, statusText: xhr.statusText, body })
    }
    xhr.send(fd)
  })
}

/** Send a batch to the drop box. One refresh-and-retry on an expired token, like `api`. */
export async function uploadDepot(
  input: DepotUpload,
  onProgress?: (fraction: number) => void,
): Promise<DepotResult> {
  let res = await send(input, localStorage.getItem('access_token'), onProgress)
  if (res.status === 401 && (await tryRefresh())) {
    res = await send(input, localStorage.getItem('access_token'), onProgress)
  }
  if (res.status === 401) {
    throw new ApiError(401, 'Session expired. Please sign in again.', 'unauthorized')
  }
  if (res.status < 200 || res.status >= 300) {
    if (res.status === 413 && !res.body) {
      // Cloudflare's or nginx's own page, not the app's JSON: no code to read.
      throw new ApiError(413, 'The upload was refused as too large (about 100 MB per request)', 'batch_too_large')
    }
    throw buildApiError(res.status, res.statusText, res.body)
  }
  return res.body as DepotResult
}

/** Split files into groups that each fit one request: at most `DEPOT_MAX_FILES` files
 *  and `DEPOT_MAX_REQUEST_BYTES` bytes, in the order given. A file that is over the
 *  byte limit on its own gets a group to itself (the server then refuses it). */
export function planRequests(files: File[]): File[][] {
  const groups: File[][] = []
  let current: File[] = []
  let bytes = 0
  for (const file of files) {
    if (current.length > 0 && (current.length >= DEPOT_MAX_FILES || bytes + file.size > DEPOT_MAX_REQUEST_BYTES)) {
      groups.push(current)
      current = []
      bytes = 0
    }
    current.push(file)
    bytes += file.size
  }
  if (current.length > 0) groups.push(current)
  return groups
}

export interface DepotBatchesHandlers {
  /** Overall progress, 0 to 1, across every request. */
  onProgress?: (fraction: number) => void
  /** A request landed: its files are in the drop box and can leave the queue. */
  onRequestDone?: (files: File[], result: DepotResult) => void
}

/** Send a selection as one request per `planRequests` group, one after the other.
 *
 *  The note and the record go with every request, so each batch on disk stands
 *  alone when it is triaged. A selection with no file is a single note-only request.
 *  If a request fails the ones before it have already landed (and were reported
 *  through `onRequestDone`); the error is thrown and the rest is not sent. */
export async function uploadDepotBatches(
  input: DepotUpload,
  { onProgress, onRequestDone }: DepotBatchesHandlers = {},
): Promise<DepotResult> {
  const groups = input.files.length > 0 ? planRequests(input.files) : [[]]
  const total = input.files.reduce((n, f) => n + f.size, 0) || 1
  let done = 0
  const sum: DepotResult = { ok: true, batch: '', files: 0, bytes: 0 }
  for (const files of groups) {
    const groupBytes = files.reduce((n, f) => n + f.size, 0)
    const res = await uploadDepot({ ...input, files }, (fraction) =>
      onProgress?.((done + fraction * groupBytes) / total),
    )
    done += groupBytes
    onProgress?.(done / total)
    onRequestDone?.(files, res)
    sum.files += res.files
    sum.bytes += res.bytes
    sum.batch = sum.batch ? `${sum.batch},${res.batch}` : res.batch
  }
  return sum
}
