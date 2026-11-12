import { useEffect } from 'react'
import { useUniverseStore } from '@/stores/universe'
import { useNavigate } from '@tanstack/react-router'

type Handler = (e: KeyboardEvent) => void

function isTypingContext(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable
}

export function useGlobalKey(key: string, handler: Handler, deps: unknown[] = []) {
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key !== key) return
      if (isTypingContext(e.target)) return
      handler(e)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)
}

export interface GoToShortcut {
  keys: string
  to: string
  label: string
}

export const GO_TO_SHORTCUTS: GoToShortcut[] = [
  { keys: 'g d', to: '/$universe', label: 'Dashboard' },
  { keys: 'g s', to: '/$universe/sets', label: 'Sets' },
  { keys: 'g a', to: '/$universe/alliances', label: 'Alliances' },
  { keys: 'g m', to: '/$universe/members', label: 'Members' },
  { keys: 'g o', to: '/$universe/rap-groups', label: 'Rap groups & labels' },
  { keys: 'g i', to: '/$universe/incidents', label: 'Incidents' },
  { keys: 'g k', to: '/$universe/cases', label: 'Court cases' },
  { keys: 'g r', to: '/$universe/sources', label: 'Sources' },
  { keys: 'g p', to: '/$universe/municipalities', label: 'Municipalities' },
  { keys: 'g x', to: '/$universe/map', label: 'Map' },
  { keys: 'g c', to: '/$universe/calendar', label: 'Calendar' },
  { keys: 'g t', to: '/$universe/timeline', label: 'Timeline' },
  { keys: 'g n', to: '/$universe/research', label: 'Research' },
  { keys: 'g u', to: '/$universe/depot', label: 'Drop box' },
]

// Shared so single-key shortcuts (like `e`) can ignore presses inside the `g`-prefix window.
let lastGPressed = 0

export function useGoToNavigation() {
  const navigate = useNavigate()

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (isTypingContext(e.target)) return
      if (e.metaKey || e.ctrlKey || e.altKey) return

      if (e.key === 'g') {
        lastGPressed = Date.now()
        return
      }
      if (Date.now() - lastGPressed > 800) return

      const target = GO_TO_SHORTCUTS.find((s) => s.keys === `g ${e.key}`)
      // Every target is a section of a universe; with none chosen there is
      // nowhere to go, so the keys fall through.
      const universe = useUniverseStore.getState().activeUniverse?.slug
      if (target && universe) {
        e.preventDefault()
        navigate({ to: target.to, params: { universe } })
        lastGPressed = 0
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [navigate])
}

export function useEditShortcut(handler: () => void) {
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key !== 'e') return
      if (isTypingContext(e.target)) return
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return
      if (Date.now() - lastGPressed < 800) return
      e.preventDefault()
      handler()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [handler])
}
