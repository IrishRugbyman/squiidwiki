import { createFileRoute } from '@tanstack/react-router'
import { textParam } from '@/lib/searchParams'

// Private drop box. The page is in _app.$universe.depot.lazy.tsx, its own chunk,
// so the main bundle does not carry a page opened a few times a week. The three
// params say what a batch is about when the page is reached from a record.
export const Route = createFileRoute('/_app/$universe/depot')({
  validateSearch: (s: Record<string, unknown>) => ({
    member: textParam(s.member),
    set: textParam(s.set),
    incident: textParam(s.incident),
  }),
})
