import { beforeEach, describe, expect, it } from 'vitest'
import type { FoundryDeployment, FoundryResource } from '@shared/ipc'
import { connectTurnPrompt } from './connectPrompt'
import {
  connectModelsContext,
  modelUse,
  modelsInUse,
  recentModels,
  rememberModels,
  usedByApp,
  type ModelSource
} from './foundryModels'

const SUB = '11111111-2222-3333-4444-555555555555'
const resource = (name: string, kind = 'AIServices'): FoundryResource => ({
  id: `/subscriptions/${SUB}/resourceGroups/rg/providers/Microsoft.CognitiveServices/accounts/${name}`,
  name,
  kind,
  location: 'eastus2',
  subscriptionId: SUB,
  resourceGroup: 'rg',
  endpoint: `https://${name}.openai.azure.com/`,
  keysAllowed: true,
  yours: true
})
const deployment = (name: string, capabilities: string[], model = name): FoundryDeployment => ({
  name,
  model,
  version: '2026-03-17',
  format: 'OpenAI',
  capabilities,
  state: 'Succeeded'
})
const AI = resource('contoso-ai')
const CHAT: ModelSource = {
  resource: AI,
  deployment: deployment('gpt-5.4-mini', ['chatCompletion']),
  auth: 'entra'
}

beforeEach(() => localStorage.clear())

describe('what a deployed model is for', () => {
  it('reads its capabilities, else its model’s name', () => {
    expect(modelUse(deployment('a', ['chatCompletion', 'responses']))).toBe('chat')
    expect(modelUse(deployment('b', ['embeddings']))).toBe('embeddings')
    expect(modelUse(deployment('c', ['imageGenerations']))).toBe('images')
    expect(modelUse(deployment('d', [], 'gpt-image-1'))).toBe('images')
    expect(modelUse(deployment('e', [], 'whisper'))).toBe('audio')
    expect(modelUse(deployment('f', [], 'model-router'))).toBe('other')
  })
})

describe('the prompt for a message sent with AI models', () => {
  it('calls each model from a function as the app, with Microsoft Entra ID, and names the role it needs', () => {
    const context = connectModelsContext([CHAT])
    expect(context).toMatch(
      /^\[Fabricator: the user added this Microsoft Foundry model to the message\./
    )
    expect(context).toContain(
      'POST https://contoso-ai.openai.azure.com/openai/v1/chat/completions with "model": "gpt-5.4-mini"'
    )
    expect(context).toContain('declare AudienceType.AzureAI')
    expect(context).toContain('ctx.Tokens.AzureAI')
    expect(context).toContain('each needs the Foundry User role on the resource')
    expect(context).toContain('never return a token or key to the browser')
  })

  it('sends a stored key for key auth, and asks for no role when every model uses one', () => {
    const openai = resource('contoso-openai', 'OpenAI')
    const keyed: ModelSource = {
      resource: openai,
      deployment: deployment('text-embedding-3-small', ['embeddings']),
      auth: 'key'
    }
    const context = connectModelsContext([keyed], {
      [openai.id.toLowerCase()]: 'FOUNDRY_CONTOSO_OPENAI_KEY'
    })
    expect(context).toContain('openai/v1/embeddings with "model": "text-embedding-3-small"')
    expect(context).toContain('send ctx.Secrets.FOUNDRY_CONTOSO_OPENAI_KEY in an api-key header')
    expect(context).not.toContain('AudienceType.AzureAI')
    expect(context).not.toContain('role on the resource')

    // No stored key (it couldn't be set up): Microsoft Entra ID, and the Azure OpenAI role.
    const fallback = connectModelsContext([keyed])
    expect(fallback).toContain('ctx.Tokens.AzureAI')
    expect(fallback).toContain('the Cognitive Services OpenAI User role')
  })

  it('points a model without a known API at its endpoint', () => {
    const audio: ModelSource = {
      resource: AI,
      deployment: deployment('whisper', ['audio']),
      auth: 'entra'
    }
    expect(connectModelsContext([audio])).toContain(
      'Its API is under https://contoso-ai.openai.azure.com/openai/v1/, with "model": "whisper"'
    )
  })

  it('asks to add data and models together when the message has no words', () => {
    const data = {
      workspaceId: 'ws-fin',
      workspaceName: 'Finance',
      item: { id: 'm1', name: 'Sales', type: 'SemanticModel' as const }
    }
    const prompt = connectTurnPrompt('  ', [data], [CHAT])
    expect(prompt).toMatch(
      /^Add these to the app, and tell me what I could build with them\.\n\n\[Fabricator: the user added this Fabric data/
    )
    expect(prompt.indexOf('Microsoft Foundry model')).toBeGreaterThan(
      prompt.indexOf('rayfin connector add')
    )
    expect(connectTurnPrompt('Summarize tickets', [], [CHAT])).toMatch(
      /^Summarize tickets\n\n\[Fabricator: the user added this Microsoft Foundry model/
    )
    expect(connectTurnPrompt('Hi', [], [])).toBe('Hi')
  })
})

describe('models the app already calls', () => {
  it('finds a resource by its endpoint’s host, and a deployment by its quoted name', () => {
    const inUse = modelsInUse([
      {
        text: "const ENDPOINT = 'https://contoso-ai.openai.azure.com/openai/v1/'\nconst MODEL = 'gpt-5.4-mini'"
      }
    ])
    expect(usedByApp(inUse, AI)).toBe(true)
    expect(usedByApp(inUse, AI, 'gpt-5.4-mini')).toBe(true)
    expect(usedByApp(inUse, AI, 'gpt-6-luna')).toBe(false)
    expect(usedByApp(inUse, resource('fabrikam-ai'))).toBe(false)
    expect(usedByApp(null, AI)).toBe(false)
  })
})

describe('recent models', () => {
  it('keeps the latest first, once each, and ignores what it can’t read', () => {
    const embed: ModelSource = {
      resource: AI,
      deployment: deployment('text-embedding-3-small', ['embeddings']),
      auth: 'key'
    }
    rememberModels([CHAT], 1)
    rememberModels([embed], 2)
    rememberModels([CHAT], 3)
    expect(recentModels().map((m) => [m.deployment.name, m.auth])).toEqual([
      ['gpt-5.4-mini', 'entra'],
      ['text-embedding-3-small', 'key']
    ])

    localStorage.setItem('fabricator.ai.models', '{"not":"a list"}')
    expect(recentModels()).toEqual([])
  })
})
