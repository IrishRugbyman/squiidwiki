import { useMutation } from '@tanstack/react-query'
import { FileText, Film, Inbox, Loader2, Upload, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { type FileRejection, useDropzone } from 'react-dropzone'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { usePageImagePaste } from '@/hooks/usePageImagePaste'
import {
  DEPOT_ACCEPT,
  DEPOT_MAX_FILE_BYTES,
  type DepotTarget,
  depotFileProblem,
  depotKind,
  formatBytes,
  planRequests,
  uploadDepotBatches,
} from '@/lib/depot'
import type { UUID } from '@/lib/types'

interface Props {
  universeId: UUID
  /** What the batch is about, when the page was opened from a record. */
  target?: DepotTarget | null
  /** The record's name, once loaded, for the chip. */
  targetLabel?: string
  onClearTarget?: () => void
}

interface Queued {
  key: string
  file: File
  /** An object URL for an image preview; absent for PDF, video, HEIC and TIFF. */
  preview?: string
}

// Browsers render these; HEIC and TIFF get the icon instead of a broken image.
const PREVIEWABLE = /\.(jpe?g|png|webp|gif)$/i

// A sanity cap on the queue, not a server limit: the page sends it in as many
// requests as it takes, but a hundred previews is already more than anyone reviews.
const MAX_QUEUE = 100

let counter = 0

export function DepotUpload({ universeId, target, targetLabel, onClearTarget }: Props) {
  const [queue, setQueue] = useState<Queued[]>([])
  const [note, setNote] = useState('')
  const [progress, setProgress] = useState(0)
  // Object URLs outlive their component unless revoked; the ref lets the unmount
  // cleanup see the queue as it is then, not as it was when the effect ran.
  const queueRef = useRef(queue)
  useEffect(() => {
    queueRef.current = queue
  }, [queue])
  useEffect(() => () => queueRef.current.forEach((q) => q.preview && URL.revokeObjectURL(q.preview)), [])

  // Files already accepted by the server during this send, for the message when a
  // later request fails and the rest stays queued.
  const landed = useRef(0)

  // A request that lands takes its files out of the queue, so a retry after a
  // failure resends only what is missing instead of filing the same scans twice.
  const dropFromQueue = useCallback((sent: File[]) => {
    setQueue((q) =>
      q.filter((item) => {
        if (!sent.includes(item.file)) return true
        if (item.preview) URL.revokeObjectURL(item.preview)
        return false
      }),
    )
  }, [])

  const send = useMutation({
    mutationFn: () => {
      landed.current = 0
      return uploadDepotBatches(
        { universeId, files: queue.map((q) => q.file), note, target },
        {
          onProgress: setProgress,
          onRequestDone: (sent, res) => {
            landed.current += res.files
            dropFromQueue(sent)
          },
        },
      )
    },
    onSuccess: (res) => {
      setNote('')
      toast.success(
        res.files > 0
          ? `${res.files} ${res.files === 1 ? 'file' : 'files'} in the drop box (${formatBytes(res.bytes)})`
          : 'Note sent to the drop box',
      )
    },
    // The failure itself is toasted globally; this says what did get through.
    onError: () => {
      if (landed.current > 0) {
        toast.message(`${landed.current} ${landed.current === 1 ? 'file is' : 'files are'} already in the drop box. The rest is still queued.`)
      }
    },
    onSettled: () => setProgress(0),
  })

  const add = useCallback((files: File[]) => {
    const accepted: Queued[] = []
    let room = MAX_QUEUE - queueRef.current.length
    for (const file of files) {
      const problem = depotFileProblem(file)
      if (problem) {
        toast.error(`${file.name}: ${problem}`)
        continue
      }
      if (room <= 0) {
        toast.error(`${file.name}: at most ${MAX_QUEUE} files at a time`)
        continue
      }
      room -= 1
      const canPreview = PREVIEWABLE.test(file.name) && typeof URL.createObjectURL === 'function'
      accepted.push({
        key: `f${(counter += 1)}`,
        file,
        preview: canPreview ? URL.createObjectURL(file) : undefined,
      })
    }
    if (accepted.length) setQueue((q) => [...q, ...accepted])
  }, [])

  const onDropRejected = useCallback((rejections: FileRejection[]) => {
    for (const r of rejections) toast.error(`${r.file.name}: ${depotFileProblem(r.file) ?? 'not accepted'}`)
  }, [])

  const { getRootProps, getInputProps, isDragActive } = useDropzone({
    onDrop: add,
    onDropRejected,
    accept: DEPOT_ACCEPT,
    multiple: true,
    disabled: send.isPending,
  })

  // A screenshot pasted anywhere on the page joins the batch.
  const pasteRef = usePageImagePaste<HTMLDivElement>((files) => add(files))

  function remove(key: string) {
    setQueue((q) => {
      const gone = q.find((x) => x.key === key)
      if (gone?.preview) URL.revokeObjectURL(gone.preview)
      return q.filter((x) => x.key !== key)
    })
  }

  const total = queue.reduce((n, q) => n + q.file.size, 0)
  const requests = planRequests(queue.map((q) => q.file)).length
  const canSend = (queue.length > 0 || note.trim().length > 0) && !send.isPending

  return (
    <div className="space-y-4">
      {target && (
        <div className="flex items-center gap-2 rounded-md border border-zinc-700 bg-zinc-900/50 px-3 py-2 text-sm">
          <span className="text-zinc-400">About {target.kind}</span>
          <span className="font-medium text-zinc-100">{targetLabel ?? '…'}</span>
          {onClearTarget && (
            <button
              type="button"
              onClick={onClearTarget}
              aria-label="Clear the record this batch is about"
              className="ml-auto rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-white"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      )}

      <div
        {...getRootProps({ ref: pasteRef })}
        tabIndex={0}
        className={`rounded-lg border border-dashed p-8 text-center outline-none transition-colors focus-visible:ring-2 focus-visible:ring-violet-500 ${
          send.isPending ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'
        } ${
          isDragActive
            ? 'border-violet-500 bg-violet-950/30'
            : 'border-zinc-700 bg-zinc-900/30 hover:border-zinc-600 hover:bg-zinc-900/50'
        }`}
      >
        <input {...getInputProps()} />
        <div className="flex flex-col items-center gap-2 text-sm text-zinc-400">
          {isDragActive ? (
            <Upload className="h-7 w-7 text-violet-400" />
          ) : (
            <Inbox className="h-7 w-7 text-zinc-400" />
          )}
          <span>{isDragActive ? 'Drop to add to the batch' : 'Drop files here, click, or paste a screenshot (Ctrl/⌘-V)'}</span>
          <span className="text-xs">
            Images, PDF and video, up to {DEPOT_MAX_FILE_BYTES / (1024 * 1024)} MB each.
          </span>
        </div>
      </div>

      {queue.length > 0 && (
        <ul className="divide-y divide-zinc-800 rounded-lg border border-zinc-800">
          {queue.map((q) => {
            const kind = depotKind(q.file.name)
            return (
              <li key={q.key} className="flex items-center gap-3 px-3 py-2">
                {q.preview ? (
                  <img src={q.preview} alt="" className="h-10 w-10 shrink-0 rounded object-cover" />
                ) : (
                  <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded bg-zinc-800 text-zinc-400">
                    {kind === 'video' ? <Film className="h-5 w-5" /> : <FileText className="h-5 w-5" />}
                  </span>
                )}
                <span className="min-w-0 flex-1 truncate text-sm text-zinc-200">{q.file.name}</span>
                <span className="shrink-0 text-xs text-zinc-400">{formatBytes(q.file.size)}</span>
                <button
                  type="button"
                  onClick={() => remove(q.key)}
                  disabled={send.isPending}
                  aria-label={`Remove ${q.file.name}`}
                  className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-white disabled:opacity-40"
                >
                  <X className="h-4 w-4" />
                </button>
              </li>
            )
          })}
        </ul>
      )}

      <div>
        <label htmlFor="depot-note" className="mb-1 block text-sm text-zinc-300">
          Note
        </label>
        <textarea
          id="depot-note"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          disabled={send.isPending}
          maxLength={4000}
          rows={4}
          placeholder="What these are, where they come from, what to do with them. A note alone is fine."
          className="w-full rounded-md border border-zinc-700 bg-zinc-900 px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-violet-500"
        />
      </div>

      {send.isPending && (
        <div
          role="progressbar"
          aria-label="Upload progress"
          aria-valuenow={Math.round(progress * 100)}
          aria-valuemin={0}
          aria-valuemax={100}
          className="h-2 overflow-hidden rounded bg-zinc-800"
        >
          <div className="h-full bg-violet-500 transition-[width]" style={{ width: `${Math.round(progress * 100)}%` }} />
        </div>
      )}

      <div className="flex items-center justify-between gap-3">
        <span className="text-xs text-zinc-400">
          {queue.length > 0
            ? `${queue.length} ${queue.length === 1 ? 'file' : 'files'}, ${formatBytes(total)}${
                requests > 1 ? `, sent in ${requests} parts` : ''
              }`
            : ''}
        </span>
        <Button onClick={() => send.mutate()} disabled={!canSend}>
          {send.isPending ? (
            <>
              <Loader2 className="mr-1.5 h-4 w-4 animate-spin" />
              Sending… {Math.round(progress * 100)}%
            </>
          ) : (
            'Send to the drop box'
          )}
        </Button>
      </div>
    </div>
  )
}
