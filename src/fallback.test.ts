import { describe, it, expect, afterEach, vi } from 'vitest'
import { generateText, streamText, simulateReadableStream } from 'ai'
import { MockLanguageModelV3 } from 'ai/test'
import { fallbackModel, isProviderOutage } from './fallback.js'
import { fallbackFor } from './registry.js'
import { configure, languageModelById } from './providers.js'
import type { CallRecord } from './call-record.js'

const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } }
const finishReason = { unified: 'stop' as const, raw: 'stop' }

function ok(text: string) {
  return new MockLanguageModelV3({
    modelId: `ok-${text}`,
    doGenerate: async () => ({ content: [{ type: 'text', text }], usage, finishReason, warnings: [] }),
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: 'text-start', id: '1' },
          { type: 'text-delta', id: '1', delta: text },
          { type: 'text-end', id: '1' },
          { type: 'finish', usage, finishReason },
        ],
      }),
    }),
  })
}
function failing(err: unknown) {
  return new MockLanguageModelV3({
    modelId: 'fail',
    doGenerate: async () => {
      throw err
    },
    doStream: async () => {
      throw err
    },
  })
}
const apiError = (statusCode: number, message = 'x', responseBody = '') => Object.assign(new Error(message), { name: 'AI_APICallError', statusCode, responseBody })

describe('제공자 장애 판정', () => {
  it('한도 · 과부하 · 서버 오류 · 잔액 · 네트워크는 넘긴다', () => {
    expect(isProviderOutage(apiError(429))).toBe(true)
    expect(isProviderOutage(apiError(529))).toBe(true)
    expect(isProviderOutage(apiError(500))).toBe(true)
    expect(isProviderOutage(apiError(503))).toBe(true)
    expect(isProviderOutage(apiError(400, 'Your credit balance is too low to access the Anthropic API.'))).toBe(true)
    expect(isProviderOutage(apiError(429, 'x', '{"error":{"code":"insufficient_quota"}}'))).toBe(true)
    expect(isProviderOutage(Object.assign(new Error('Cannot connect to API: fetch failed'), { isRetryable: true }))).toBe(true)
    expect(isProviderOutage(new TypeError('fetch failed'))).toBe(true)
  })
  it('우리 잘못(요청 오류 · 인증 · 꼴) · 취소는 넘기지 않는다', () => {
    expect(isProviderOutage(apiError(400, 'messages: field required'))).toBe(false)
    expect(isProviderOutage(apiError(401, 'invalid x-api-key'))).toBe(false)
    expect(isProviderOutage(apiError(404, 'model not found'))).toBe(false)
    expect(isProviderOutage(Object.assign(new Error('aborted'), { name: 'AbortError' }))).toBe(false)
    expect(isProviderOutage(Object.assign(new Error('timed out'), { name: 'TimeoutError' }))).toBe(false)
    expect(isProviderOutage(new Error('No object generated: response did not match schema'))).toBe(false)
  })
})

describe('넘김 모델', () => {
  it('1차가 성공하면 백업을 만들지도 않는다', async () => {
    const make = vi.fn(() => ok('백업'))
    const r = await generateText({ model: fallbackModel(ok('1차'), make), prompt: 'p' })
    expect(r.text).toBe('1차')
    expect(make).not.toHaveBeenCalled()
  })
  it('1차가 제공자 장애면 백업으로 한 번 더 한다', async () => {
    const r = await generateText({ model: fallbackModel(failing(apiError(529)), () => ok('백업')), prompt: 'p', maxRetries: 0 })
    expect(r.text).toBe('백업')
  })
  it('우리 잘못이면 넘기지 않고 1차 오류를 던진다', async () => {
    const make = vi.fn(() => ok('백업'))
    await expect(generateText({ model: fallbackModel(failing(apiError(400, 'bad request')), make), prompt: 'p', maxRetries: 0 })).rejects.toThrow('bad request')
    expect(make).not.toHaveBeenCalled()
  })
  it('백업이 없으면(키 없음) 1차 오류를 던진다', async () => {
    await expect(generateText({ model: fallbackModel(failing(apiError(529, '과부하')), () => null), prompt: 'p', maxRetries: 0 })).rejects.toThrow('과부하')
  })
  it('백업도 실패하면 1차 오류를 던진다(진단을 흐리지 않는다)', async () => {
    const err = await generateText({ model: fallbackModel(failing(apiError(529, '1차 과부하')), () => failing(apiError(500, '백업 죽음'))), prompt: 'p', maxRetries: 0 }).catch((e) => e)
    expect(String(err.message)).toContain('1차 과부하')
  })
  it('스트림: 열기 전에 실패하면 백업 스트림으로', async () => {
    const r = streamText({ model: fallbackModel(failing(apiError(429)), () => ok('백업')), prompt: 'p', maxRetries: 0 })
    expect(await r.text).toBe('백업')
  })
})

describe('백업 모델 등록', () => {
  afterEach(() => {
    delete process.env.AIFED_FALLBACK_DRAFT
  })
  it('fast · draft · head 는 챗GPT 백업이 있고 나머지는 없다', () => {
    expect(fallbackFor('fast')).toMatchObject({ provider: 'openai' })
    expect(fallbackFor('draft')).toMatchObject({ provider: 'openai' })
    expect(fallbackFor('head')).toMatchObject({ provider: 'openai' })
    expect(fallbackFor('worker.claude')).toBeNull()
    expect(fallbackFor('worker.openai')).toBeNull()
  })
  it('환경변수로 목록 안의 모델로 바꿀 수 있고, 목록 밖이면 기본값', () => {
    process.env.AIFED_FALLBACK_DRAFT = 'gpt-6.2-sol'
    expect(fallbackFor('draft')).toEqual({ provider: 'openai', id: 'gpt-6.2-sol' })
    process.env.AIFED_FALLBACK_DRAFT = 'gpt-없는-모델'
    expect(fallbackFor('draft')?.id).not.toBe('gpt-없는-모델')
  })
})

describe('라이브러리 배선: 넘김 · 호출 기록', () => {
  afterEach(() => configure({}))

  it('넘김을 켜면 1차(Anthropic) 장애 때 OpenAI 를 부르고, 두 호출 모두 기록에 남는다(백업 줄에 원래 모델)', async () => {
    const urls: string[] = []
    const records: CallRecord[] = []
    const fakeFetch = (status: number) =>
      (async (url: string | URL | Request) => {
        urls.push(String(url))
        return new Response(JSON.stringify({ error: { type: 'overloaded_error', message: '과부하' } }), { status, headers: { 'content-type': 'application/json' } })
      }) as typeof fetch
    configure({
      keys: { anthropic: () => 'k-a', openai: () => 'k-o' },
      fetchFor: (p) => (p === 'anthropic' ? fakeFetch(529) : fakeFetch(500)),
      fallback: true,
      recordCall: (r) => void records.push(r),
    })
    const model = languageModelById('anthropic', 'claude-sonnet-4-6', 'draft')
    const err = await generateText({ model, prompt: 'p', maxRetries: 0 }).catch((e) => e)
    expect(err.statusCode).toBe(529)
    expect(urls.some((u) => u.includes('anthropic'))).toBe(true)
    expect(urls.some((u) => u.includes('openai'))).toBe(true)
    expect(records).toHaveLength(2)
    expect(records[0]).toMatchObject({ provider: 'anthropic', model: 'claude-sonnet-4-6', fallbackFrom: null })
    expect(records[1]).toMatchObject({ provider: 'openai', fallbackFrom: 'claude-sonnet-4-6' })
  })

  it('넘김이 꺼져 있으면(기본) OpenAI 를 부르지 않는다', async () => {
    const urls: string[] = []
    configure({
      keys: { anthropic: () => 'k-a', openai: () => 'k-o' },
      fetchFor: () =>
        (async (url: string | URL | Request) => {
          urls.push(String(url))
          return new Response('{"error":{"message":"과부하"}}', { status: 529, headers: { 'content-type': 'application/json' } })
        }) as typeof fetch,
    })
    await generateText({ model: languageModelById('anthropic', 'claude-sonnet-4-6', 'draft'), prompt: 'p', maxRetries: 0 }).catch(() => null)
    expect(urls.every((u) => !u.includes('openai'))).toBe(true)
  })

  it('넘김을 켜도 OpenAI 키가 없으면 부르지 않는다', async () => {
    const urls: string[] = []
    configure({
      keys: { anthropic: () => 'k-a', openai: () => undefined },
      fetchFor: () =>
        (async (url: string | URL | Request) => {
          urls.push(String(url))
          return new Response('{"error":{"message":"과부하"}}', { status: 529, headers: { 'content-type': 'application/json' } })
        }) as typeof fetch,
      fallback: true,
    })
    await generateText({ model: languageModelById('anthropic', 'claude-sonnet-4-6', 'draft'), prompt: 'p', maxRetries: 0 }).catch(() => null)
    expect(urls.every((u) => !u.includes('openai'))).toBe(true)
  })
})
