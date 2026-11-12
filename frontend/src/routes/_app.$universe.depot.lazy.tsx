import { createLazyFileRoute, useNavigate } from '@tanstack/react-router'
import { DepotUpload } from '@/components/depot/DepotUpload'
import { NoUniverse } from '@/components/NoUniverse'
import { PageHeader } from '@/components/PageHeader'
import type { DepotTarget } from '@/lib/depot'
import { useIncident, useMember, useSet } from '@/lib/queries'
import { useUniverseStore } from '@/stores/universe'

export const Route = createLazyFileRoute('/_app/$universe/depot')({
  component: DepotPage,
})

function DepotPage() {
  const universe = useUniverseStore((s) => s.activeUniverse)
  const search = Route.useSearch()
  const navigate = useNavigate()

  const target: DepotTarget | null = search.member
    ? { kind: 'member', id: search.member }
    : search.set
      ? { kind: 'set', id: search.set }
      : search.incident
        ? { kind: 'incident', id: search.incident }
        : null

  // Each hook only fires for its own kind: an empty universe id disables the query.
  const member = useMember(search.member ?? '', search.member ? (universe?.id ?? null) : null)
  const set = useSet(search.set ?? '', universe?.id ?? null, !!search.set)
  const incident = useIncident(search.incident ?? '', search.incident ? (universe?.id ?? null) : null)

  if (!universe) return <NoUniverse />

  const label =
    member.data?.display_name ??
    set.data?.name ??
    (incident.data
      ? [incident.data.type, incident.data.location_text].filter(Boolean).join(' ')
      : undefined)

  return (
    <div className="max-w-3xl">
      <PageHeader
        title="Drop box"
        description="Photos, PDFs and videos for the research files. They land on the server, not on the wiki, and are filed by hand."
      />
      <DepotUpload
        universeId={universe.id}
        target={target}
        targetLabel={label}
        onClearTarget={() =>
          navigate({
            to: '/$universe/depot',
            params: { universe: universe.slug },
            search: { member: undefined, set: undefined, incident: undefined },
            replace: true,
          })
        }
      />
    </div>
  )
}
