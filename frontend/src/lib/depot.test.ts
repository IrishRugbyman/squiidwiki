import { describe, expect, it } from 'vitest'
import { ApiError } from '@/lib/api'
import {
  depotFileProblem,
  depotKind,
  formatBytes,
  planRequests,
  uploadDepot,
  uploadDepotBatches,
} from '@/lib/depot'
import { captureSends } from '@/test/captureSends'
import { HttpResponse, http, server } from '@/test/msw'

const UNIVERSE = '11111111-1111-4111-8111-111111111111'
const MEMBER = '22222222-2222-4222-8222-222222222222'

const pdf = () => new File(['%PDF-'], 'docket.pdf', { type: 'application/pdf' })

const MB = 1024 * 1024

/** A tiny file that reports `mb` megabytes, so planning can be tested without the bytes. */
function sized(name: string, mb: number): File {
  const f = new File(['x'], name)
  Object.defineProperty(f, 'size', { value: mb * MB })
  return f
}

describe('depotKind', () => {
  it.each([
    ['shot.JPG', 'image'],
    ['scan.tiff', 'image'],
    ['photo.heic', 'image'],
    ['docket.pdf', 'pdf'],
    ['clip.MOV', 'video'],
    ['clip.webm', 'video'],
  ])('%s is a %s', (name, kind) => {
    expect(depotKind(name)).toBe(kind)
  })

  it.each(['run.exe', 'page.html', 'archive.zip', 'noext', 'photo.jpg.exe'])('%s is refused', (name) => {
    expect(depotKind(name)).toBeNull()
  })
})

describe('depotFileProblem', () => {
  it('accepts a normal file', () => {
    expect(depotFileProblem(pdf())).toBeNull()
  })

  it('refuses an empty file and a foreign format', () => {
    expect(depotFileProblem(new File([], 'empty.pdf'))).toBe('empty file')
    expect(depotFileProblem(new File(['x'], 'a.zip'))).toMatch(/format not accepted/)
  })

  it('accepts a file right at the limit and refuses one just over it', () => {
    expect(depotFileProblem(sized('edge.mp4', 90))).toBeNull()
    expect(depotFileProblem(sized('big.mp4', 91))).toMatch(/^over 90 MB/)
  })
})

describe('formatBytes', () => {
  it('scales the unit', () => {
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(2048)).toBe('2 KB')
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB')
    expect(formatBytes(150 * 1024 * 1024)).toBe('150 MB')
    expect(formatBytes(3 * 1024 * 1024 * 1024)).toBe('3.0 GB')
  })
})

describe('uploadDepot', () => {
  it('posts the universe, the note, the target and every file', async () => {
    const bodies = captureSends()
    let auth: string | null = null
    server.use(
      http.post('/api/v1/depot', ({ request }) => {
        auth = request.headers.get('authorization')
        return HttpResponse.json({ ok: true, batch: 'b', files: 1, bytes: 5 }, { status: 201 })
      }),
    )
    localStorage.setItem('access_token', 'tok')
    const res = await uploadDepot({
      universeId: UNIVERSE,
      files: [pdf()],
      note: '  from the clerk  ',
      target: { kind: 'member', id: MEMBER },
    })
    expect(res.files).toBe(1)
    expect(auth).toBe('Bearer tok')
    expect(bodies).toHaveLength(1)
    const form = bodies[0]
    expect(form.get('universe_id')).toBe(UNIVERSE)
    expect(form.get('note')).toBe('from the clerk')
    expect(form.get('member_id')).toBe(MEMBER)
    expect(form.get('set_id')).toBeNull()
    expect(form.getAll('files').map((f) => (f as File).name)).toEqual(['docket.pdf'])
  })

  it('carries the backend error code through', async () => {
    server.use(
      http.post('/api/v1/depot', () =>
        HttpResponse.json({ detail: 'big.mp4 exceeds 200 MB', code: 'file_too_large' }, { status: 413 }),
      ),
    )
    const err = await uploadDepot({ universeId: UNIVERSE, files: [pdf()], note: '' }).catch((e) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect(err.status).toBe(413)
    expect(err.code).toBe('file_too_large')
    expect(err.message).toBe('big.mp4 exceeds 200 MB')
  })

  it("explains nginx's own HTML 413", async () => {
    server.use(
      http.post('/api/v1/depot', () =>
        HttpResponse.text('<html>413 Request Entity Too Large</html>', { status: 413 }),
      ),
    )
    const err = await uploadDepot({ universeId: UNIVERSE, files: [pdf()], note: '' }).catch((e) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect(err.status).toBe(413)
    expect(err.message).toMatch(/too large/i)
  })

  it('refreshes an expired token once and retries', async () => {
    const tokens: (string | null)[] = []
    server.use(
      http.post('/api/v1/depot', ({ request }) => {
        const auth = request.headers.get('authorization')
        tokens.push(auth)
        return auth === 'Bearer fresh'
          ? HttpResponse.json({ ok: true, batch: 'b', files: 0, bytes: 0 }, { status: 201 })
          : HttpResponse.json({ detail: 'expired' }, { status: 401 })
      }),
      http.post('/api/v1/auth/refresh', () => HttpResponse.json({ access_token: 'fresh' })),
    )
    localStorage.setItem('access_token', 'stale')
    await uploadDepot({ universeId: UNIVERSE, files: [], note: 'x' })
    expect(tokens).toEqual(['Bearer stale', 'Bearer fresh'])
  })

  it('gives up with a session error when the refresh fails', async () => {
    server.use(
      http.post('/api/v1/depot', () => HttpResponse.json({ detail: 'expired' }, { status: 401 })),
      http.post('/api/v1/auth/refresh', () => new HttpResponse(null, { status: 401 })),
    )
    const err = await uploadDepot({ universeId: UNIVERSE, files: [], note: 'x' }).catch((e) => e)
    expect(err.status).toBe(401)
    expect(err.code).toBe('unauthorized')
  })
})

describe('planRequests', () => {
  const names = (groups: File[][]) => groups.map((g) => g.map((f) => f.name))

  it('sends nothing for no file', () => {
    expect(planRequests([])).toEqual([])
  })

  it('keeps a small selection in one request, order preserved', () => {
    expect(names(planRequests([sized('a.pdf', 5), sized('b.pdf', 5), sized('c.pdf', 5)]))).toEqual([
      ['a.pdf', 'b.pdf', 'c.pdf'],
    ])
  })

  it('starts a new request when the next file would pass the byte limit', () => {
    const groups = planRequests([sized('a.mp4', 50), sized('b.mp4', 50), sized('c.mp4', 10)])
    expect(names(groups)).toEqual([['a.mp4'], ['b.mp4', 'c.mp4']])
  })

  it('fits exactly 90 MB in one request', () => {
    expect(names(planRequests([sized('a.mp4', 45), sized('b.mp4', 45)]))).toEqual([['a.mp4', 'b.mp4']])
  })

  it('starts a new request after 20 files', () => {
    const files = Array.from({ length: 25 }, (_, i) => sized(`f${i}.jpg`, 0))
    expect(planRequests(files).map((g) => g.length)).toEqual([20, 5])
  })

  it('gives a file over the limit a request of its own', () => {
    const groups = planRequests([sized('a.pdf', 10), sized('huge.mp4', 200), sized('b.pdf', 10)])
    expect(names(groups)).toEqual([['a.pdf'], ['huge.mp4'], ['b.pdf']])
  })
})

describe('uploadDepotBatches', () => {
  /** 201 for the first `okCount` requests, then 500; counts every request. */
  function serve(okCount = Infinity) {
    const state = { calls: 0 }
    server.use(
      http.post('/api/v1/depot', () => {
        state.calls += 1
        return state.calls <= okCount
          ? HttpResponse.json({ ok: true, batch: `b${state.calls}`, files: 1, bytes: 10 }, { status: 201 })
          : HttpResponse.json({ detail: 'disk full', code: 'boom' }, { status: 500 })
      }),
    )
    return state
  }

  it('sends one request per group, in order, with the note on each', async () => {
    const bodies = captureSends()
    const state = serve()
    const done: string[][] = []
    const res = await uploadDepotBatches(
      { universeId: UNIVERSE, files: [sized('a.mp4', 50), sized('b.mp4', 50)], note: 'clerk', target: { kind: 'set', id: MEMBER } },
      { onRequestDone: (files) => done.push(files.map((f) => f.name)) },
    )
    expect(state.calls).toBe(2)
    expect(bodies.map((b) => b.getAll('files').map((f) => (f as File).name))).toEqual([['a.mp4'], ['b.mp4']])
    expect(bodies.map((b) => b.get('note'))).toEqual(['clerk', 'clerk'])
    expect(bodies.map((b) => b.get('set_id'))).toEqual([MEMBER, MEMBER])
    expect(done).toEqual([['a.mp4'], ['b.mp4']])
    expect(res).toEqual({ ok: true, batch: 'b1,b2', files: 2, bytes: 20 })
  })

  it('stops at the first failing request and has already reported what landed', async () => {
    const state = serve(1)
    const done: string[][] = []
    const err = await uploadDepotBatches(
      { universeId: UNIVERSE, files: [sized('a.mp4', 50), sized('b.mp4', 50), sized('c.mp4', 50)], note: '' },
      { onRequestDone: (files) => done.push(files.map((f) => f.name)) },
    ).catch((e) => e)
    expect(err).toBeInstanceOf(ApiError)
    expect(err.status).toBe(500)
    expect(state.calls).toBe(2) // c.mp4 was never attempted
    expect(done).toEqual([['a.mp4']])
  })

  it('reports overall progress by bytes', async () => {
    serve()
    const seen: number[] = []
    await uploadDepotBatches(
      { universeId: UNIVERSE, files: [sized('a.mp4', 50), sized('b.mp4', 50)], note: '' },
      { onProgress: (f) => seen.push(f) },
    )
    expect(seen).toContain(0.5)
    expect(seen.at(-1)).toBe(1)
    expect(seen).toEqual([...seen].sort((x, y) => x - y)) // never goes backwards
  })

  it('is a single note-only request when there is no file', async () => {
    const bodies = captureSends()
    const state = serve()
    await uploadDepotBatches({ universeId: UNIVERSE, files: [], note: 'date is wrong' })
    expect(state.calls).toBe(1)
    expect(bodies[0].getAll('files')).toEqual([])
    expect(bodies[0].get('note')).toBe('date is wrong')
  })
})
