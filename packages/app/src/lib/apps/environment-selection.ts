import type { EnvironmentChoice, EnvironmentPage } from './environment-target'

export function isSelectable(choice: EnvironmentChoice) {
  return choice.lifecycle === 'active' && !('frozen' in choice && choice.frozen)
}

export function resolveSelection(
  intent: 'open' | 'work',
  explicitId: string | null | undefined,
  page: EnvironmentPage,
): string | null {
  const id = explicitId ?? (intent === 'open' ? page.defaultEnvironmentId : page.defaultWorkEnvironmentId)
  return id && page.items.some(item => item.appEnvironmentId === id && isSelectable(item)) ? id : null
}
