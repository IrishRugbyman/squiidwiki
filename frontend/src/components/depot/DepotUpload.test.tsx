import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { toast } from 'sonner'
import { captureSends } from '@/test/captureSends'
import { HttpResponse, http, server } from '@/test/msw'
import { renderWithClient } from '@/test/utils'
import { DepotUpload } from './DepotUpload'

const UNIVERSE = '11111111-1111-4111-8111-111111111111'
const MEMBER = '22222222-2222-4222-8222-222222222222'

interface Seen {
  note: FormDataEntryValue | null
  memberId: FormDataEntryValue | null
  names: string[]
}

/** Answers POST /depot with a 201 and returns what each request was built with. */
function serveDepot() {
  const sent = captureSends()
  server.use(
    http.post('/api/v1/depot', () =>
      HttpResponse.json({ ok: true, batch: 'b', files: 0, bytes: 0 }, { status: 201 }),
    ),
  )
  return {
    get batches(): Seen[] {
      return sent.map((form) => ({
        note: form.get('note'),
        memberId: form.get('member_id'),
        names: form.getAll('files').map((f) => (f as File).name),
      }))
    },
  }
}

// applyAccept off: the component's own validation, not the input's accept
// attribute, is what is under test for the refused formats.
const user = () => userEvent.setup({ applyAccept: false })

const input = () => document.querySelector('input[type="file"]') as HTMLInputElement
const pdf = (name: string) => new File(['%PDF-1.7'], name, { type: 'application/pdf' })

describe('DepotUpload', () => {
  it('cannot send an empty batch', () => {
    renderWithClient(<DepotUpload universeId={UNIVERSE} />)
    expect(screen.getByRole('button', { name: /send to the drop box/i })).toBeDisabled()
  })

  it('sends a note alone', async () => {
    const depot = serveDepot()
    const u = user()
    renderWithClient(<DepotUpload universeId={UNIVERSE} />)
    await u.type(screen.getByLabelText('Note'), 'the date on his page is wrong')
    await u.click(screen.getByRole('button', { name: /send to the drop box/i }))
    await waitFor(() => expect(depot.batches).toHaveLength(1))
    expect(depot.batches[0]).toEqual({ note: 'the date on his page is wrong', memberId: null, names: [] })
    // The form empties once the batch is in.
    await waitFor(() => expect(screen.getByLabelText('Note')).toHaveValue(''))
  })

  it('lists the dropped files, lets one be removed, and sends the rest with the record', async () => {
    const depot = serveDepot()
    const u = user()
    renderWithClient(
      <DepotUpload universeId={UNIVERSE} target={{ kind: 'member', id: MEMBER }} targetLabel="Ghost" />,
    )
    expect(screen.getByText('Ghost')).toBeInTheDocument()

    await u.upload(input(), [pdf('a.pdf'), pdf('b.pdf')])
    expect(await screen.findByText('a.pdf')).toBeInTheDocument()
    expect(screen.getByText('b.pdf')).toBeInTheDocument()

    await u.click(screen.getByRole('button', { name: 'Remove a.pdf' }))
    expect(screen.queryByText('a.pdf')).not.toBeInTheDocument()

    await u.click(screen.getByRole('button', { name: /send to the drop box/i }))
    await waitFor(() => expect(depot.batches).toHaveLength(1))
    // a.pdf was removed, so only b.pdf went up.
    expect(depot.batches[0].names).toEqual(['b.pdf'])
    expect(depot.batches[0].memberId).toBe(MEMBER)
    await waitFor(() => expect(screen.queryByText('b.pdf')).not.toBeInTheDocument())
  })

  it('refuses a format the server would refuse, and never queues it', async () => {
    const error = vi.spyOn(toast, 'error').mockImplementation(() => 'id')
    const u = user()
    renderWithClient(<DepotUpload universeId={UNIVERSE} />)
    await u.upload(input(), new File(['MZ'], 'run.exe'))
    await waitFor(() => expect(error).toHaveBeenCalled())
    expect(String(error.mock.calls[0][0])).toContain('run.exe')
    expect(screen.queryByText('run.exe')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /send to the drop box/i })).toBeDisabled()
  })

  it('keeps what did not land when a later request fails, and a retry does not resend the rest', async () => {
    const message = vi.spyOn(toast, 'message').mockImplementation(() => 'id')
    const bodies = captureSends()
    let calls = 0
    let failSecond = true
    server.use(
      http.post('/api/v1/depot', () => {
        calls += 1
        return calls === 2 && failSecond
          ? HttpResponse.json({ detail: 'disk full', code: 'boom' }, { status: 500 })
          : HttpResponse.json({ ok: true, batch: `b${calls}`, files: 1, bytes: 10 }, { status: 201 })
      }),
    )
    // 50 MB each: together over one request's 90 MB, so two parts. The files hold a
    // byte; only the size they report is large.
    const big = (name: string) => {
      const f = new File(['x'], name)
      Object.defineProperty(f, 'size', { value: 50 * 1024 * 1024 })
      return f
    }
    const u = user()
    renderWithClient(<DepotUpload universeId={UNIVERSE} />)
    await u.upload(input(), [big('a.mp4'), big('b.mp4')])
    expect(await screen.findByText(/sent in 2 parts/)).toBeInTheDocument()

    await u.click(screen.getByRole('button', { name: /send to the drop box/i }))
    // The first part landed and left the queue; the second failed and stayed.
    await waitFor(() => expect(screen.queryByText('a.mp4')).not.toBeInTheDocument())
    expect(screen.getByText('b.mp4')).toBeInTheDocument()
    await waitFor(() => expect(message).toHaveBeenCalled())
    expect(String(message.mock.calls[0][0])).toMatch(/1 file is already in the drop box/)

    failSecond = false
    await u.click(await screen.findByRole('button', { name: /send to the drop box/i }))
    await waitFor(() => expect(screen.queryByText('b.mp4')).not.toBeInTheDocument())
    expect(bodies.map((b) => b.getAll('files').map((f) => (f as File).name))).toEqual([
      ['a.mp4'],
      ['b.mp4'],
      ['b.mp4'],
    ])
  })

  it('clears the record the batch is about', async () => {
    const onClear = vi.fn()
    const u = user()
    renderWithClient(
      <DepotUpload
        universeId={UNIVERSE}
        target={{ kind: 'member', id: MEMBER }}
        targetLabel="Ghost"
        onClearTarget={onClear}
      />,
    )
    await u.click(screen.getByRole('button', { name: /clear the record/i }))
    expect(onClear).toHaveBeenCalledOnce()
  })
})
