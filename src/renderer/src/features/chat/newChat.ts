import { MASTER_PROJECT_KEY } from '../../../../shared/types'
import { useStore } from '../../store'

/** Opens a new draft chat for the project in view (or the first project from the global view). */
export function startNewChat(): void {
  const s = useStore.getState()
  const projectKey =
    s.view.kind === 'project' && s.view.projectKey !== MASTER_PROJECT_KEY
      ? s.view.projectKey
      : (s.projects[0]?.projectKey ?? s.snapshot.projects[0]?.projectKey)
  if (!projectKey) return
  void s.createChat({ projectKey }).catch((e) => console.error(e))
}
