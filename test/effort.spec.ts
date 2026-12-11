import { describe, expect, test } from 'bun:test'
import { DEFAULT_OPENROUTER } from '../src/hub/openrouter'
import {
  buildEffortChatRequest, buildEffortRequest, EFFORT_CRITERIA, effortFrom, judgeEffortLaya, judgeEffortOpenRouter, JUDGED_EFFORTS, nextEffort, parseEffort,
  type EffortInput,
} from '../src/hub/effort'

const input: EffortInput = {
  bot: 'hubbot',
  newest: { user: 'ana', text: '@hubbot yes, do the migration' },
  earlier: [{ user: 'hubbot', bot: true, text: 'Want me to move the billing tables to the new schema?' }],
  people: [{ user: 'ana' }, { user: 'hubbot', bot: true }],
}
const answer = (level: string) => ({ answers: { effort: { type: 'choice', probabilities: { low: 0.05, medium: 0.1, high: 0.15, xhigh: 0.05, [level]: 0.65 } } } })

describe('the effort question', () => {
  test('one choice between low and xhigh about the newest post, with the thread as Laya reads it', () => {
    const body = buildEffortRequest({ ...input, model: 'laya' }) as { model: string; state: string; questions: Record<string, { criteria: Record<string, string>; instructions: string }> }
    expect(body.model).toBe('laya')
    expect(Object.keys(body.questions)).toEqual(['effort'])
    expect(Object.keys(body.questions.effort!.criteria)).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(body.questions.effort!.instructions).toContain('@hubbot')
    expect(body.state).toContain('>> @ana: @hubbot yes, do the migration')
    expect(body.state).toContain('@hubbot (AI assistant): Want me to move the billing tables')
    // An option holds 48 of Laya's tokens.
    for (const text of Object.values(EFFORT_CRITERIA)) expect(text.length).toBeLessThan(100)
    expect(JUDGED_EFFORTS).not.toContain('max' as never)
  })

  test('the likeliest level wins; no answer is an error', () => {
    expect(effortFrom(answer('high').answers)).toEqual({ level: 'high', p: 0.65 })
    expect(() => effortFrom({ effort: { probabilities: {} } })).toThrow('no answer about effort')
    expect(() => effortFrom({})).toThrow('no answer about effort')
  })

  test('a chat model answers in JSON, also fenced; anything else is an error', () => {
    const body = buildEffortChatRequest(DEFAULT_OPENROUTER, input) as { response_format: { json_schema: { schema: { properties: { effort: { enum: string[] } } } } }; provider: unknown; messages: { content: string }[] }
    expect(body.response_format.json_schema.schema.properties.effort.enum).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(body.provider).toEqual({ require_parameters: true, data_collection: 'deny' })
    expect(body.messages[1]!.content).toContain('>> @ana: @hubbot yes, do the migration')
    expect(parseEffort('{"effort":"xhigh"}')).toBe('xhigh')
    expect(parseEffort('```json\n{ "effort": "Low" }\n```')).toBe('low')
    expect(() => parseEffort('{"effort":"max"}')).toThrow('no effort')
    expect(() => parseEffort('high')).toThrow('no effort')
  })

  test('a busy session is only raised; an idle one takes the level; the same level changes nothing', () => {
    expect(nextEffort('xhigh', 'low', false)).toBe('low')
    expect(nextEffort('xhigh', 'low', true)).toBeUndefined()
    expect(nextEffort('low', 'high', true)).toBe('high')
    expect(nextEffort('high', 'high', false)).toBeUndefined()
    expect(nextEffort(undefined, 'low', true)).toBeUndefined() // its own level counts as medium
    expect(nextEffort(undefined, 'high', true)).toBe('high')
    expect(nextEffort('max', 'xhigh', true)).toBeUndefined()
    expect(nextEffort('max', 'low', false)).toBe('low')
  })
})

describe('asking the judge', () => {
  test('Laya: /v1/systemone', async () => {
    const seen: string[] = []
    const fetchFn = (async (url: string, init: RequestInit) => {
      seen.push(`${url} ${Object.keys(JSON.parse(String(init.body)).questions).join(',')}`)
      return Response.json(answer('xhigh'))
    }) as unknown as typeof fetch
    expect(await judgeEffortLaya({ url: 'http://laya/', model: 'laya', timeoutMs: 1000 }, input, fetchFn)).toEqual({ level: 'xhigh', p: 0.65, by: 'Laya' })
    expect(seen).toEqual(['http://laya/v1/systemone effort'])
  })

  test('OpenRouter: the Decisions API for a decision model, chat/completions for any other', async () => {
    const calls: string[] = []
    const fetchFn = (modality: string) => (async (url: string) => {
      calls.push(url.replace('https://openrouter.ai/api', ''))
      if (url.includes('/models/')) return Response.json({ data: { architecture: { output_modalities: [modality] }, endpoints: [{}] } })
      if (url.endsWith('/alpha/decisions')) return Response.json(answer('medium'))
      return Response.json({ choices: [{ message: { content: '{"effort":"high"}' } }] })
    }) as unknown as typeof fetch
    const cfg = { ...DEFAULT_OPENROUTER, apiKey: 'sk-or-test' }
    expect(await judgeEffortOpenRouter({ ...cfg, model: 'acme/decider-1' }, input, fetchFn('decisions'))).toEqual({ level: 'medium', p: 0.65, by: 'acme/decider-1' })
    expect(await judgeEffortOpenRouter({ ...cfg, model: 'acme/chatty-1' }, input, fetchFn('text'))).toEqual({ level: 'high', p: 1, by: 'acme/chatty-1' })
    expect(calls).toEqual(['/v1/models/acme/decider-1/endpoints', '/alpha/decisions', '/v1/models/acme/chatty-1/endpoints', '/v1/chat/completions'])
    await expect(judgeEffortOpenRouter({ ...cfg, apiKey: undefined, model: 'acme/chatty-1' }, input, fetchFn('text'))).rejects.toThrow('no OPENROUTER_API_KEY')
  })
})
