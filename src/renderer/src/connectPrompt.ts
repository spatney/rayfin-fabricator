import { connectDataContext, type DataSource } from './fabricData'
import { connectModelsContext, type ModelSource } from './foundryModels'

/** What to ask for when a message carries picks but no words. */
function defaultAsk(sources: number, models: number): string {
  if (models === 0) {
    return `Connect ${sources === 1 ? 'this data' : 'these data sources'} to the app, and tell me what I could build with ${sources === 1 ? 'it' : 'them'}.`
  }
  if (sources === 0) {
    return `Add ${models === 1 ? 'this model' : 'these models'} to the app, and tell me what I could build with ${models === 1 ? 'it' : 'them'}.`
  }
  return 'Add these to the app, and tell me what I could build with them.'
}

/**
 * What Copilot receives for a message sent with picks from Add data and AI: the
 * message (or, with none, a request to add them), then how to add each one.
 * `secrets` names the secret holding each key-auth resource's key, by resource id.
 */
export function connectTurnPrompt(
  text: string,
  sources: readonly DataSource[],
  models: readonly ModelSource[],
  secrets: Readonly<Record<string, string>> = {}
): string {
  const parts = [connectDataContext(sources), connectModelsContext(models, secrets)].filter(Boolean)
  if (parts.length === 0) return text
  const ask = text.trim() || defaultAsk(sources.length, models.length)
  return `${ask}\n\n${parts.join('\n\n')}`
}
