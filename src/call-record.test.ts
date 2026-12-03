import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { generateText, streamText, simulateReadableStream, wrapLanguageModel, tool, jsonSchema } from 'ai'
import { MockLanguageModelV3 } from 'ai/test'
import {
  callRecordMiddleware,
  setCallSink,
  withAiTrace,
  currentAiTraceId,
  CALL_RECORD_MAX_CHARS,
  type CallRecord,
} from './call-record.js'
import { withAiOperation } from './usage-record.js'

const usage = { inputTokens: { total: 1000, noCache: 1000, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 200, text: 200, reasoning: 0 } }
const finishReason = { unified: 'stop' as const, raw: 'end_turn' }
const tag = { provider: 'anthropic' as const, model: 'claude-sonnet-4-6', role: 'draft' }

function genModel(text = '답') {
  return new MockLanguageModelV3({
    doGenerate: async () => ({ content: [{ type: 'text', text }], usage, finishReason, warnings: [] }),
  })
}
function streamModel() {
  return new MockLanguageModelV3({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: 'reasoning-start', id: 'r' },
          { type: 'reasoning-delta', id: 'r', delta: '생각' },
          { type: 'reasoning-end', id: 'r' },
          { type: 'text-start', id: '1' },
          { type: 'text-delta', id: '1', delta: '가' },
          { type: 'text-delta', id: '1', delta: '나' },
          { type: 'text-end', id: '1' },
          { type: 'tool-call', toolCallId: 't1', toolName: 'stock', input: '{"name":"에탄올"}' },
          { type: 'finish', usage, finishReason: { unified: 'tool-calls', raw: 'tool_use' } },
        ],
      }),
    }),
  })
}
function failModel(message = '서버 오류') {
  return new MockLanguageModelV3({
    doGenerate: async () => {
      throw Object.assign(new Error(message), { statusCode: 529 })
    },
  })
}

let seen: CallRecord[] = []
beforeEach(() => {
  seen = []
  setCallSink((r) => void seen.push(r))
})
afterEach(() => setCallSink(undefined))

describe('호출 기록 미들웨어', () => {
  it('generate: 보낸 요청 전체(지시문 · 질문 · 도구 설명 · 설정)와 받은 답을 한 건으로 남긴다', async () => {
    const model = wrapLanguageModel({ model: genModel(), middleware: callRecordMiddleware(tag) })
    const r = await generateText({
      model,
      system: '너는 품질 담당자를 돕는다.',
      prompt: '부적합 내용을 정리해 줘',
      maxOutputTokens: 800,
      temperature: 0.2,
      tools: {
        stock: tool({ description: '재고를 읽는다', inputSchema: jsonSchema({ type: 'object', properties: { name: { type: 'string' } } }) }),
      },
    })
    expect(r.text).toBe('답')
    expect(seen).toHaveLength(1)
    const c = seen[0]
    expect(c).toMatchObject({ role: 'draft', provider: 'anthropic', model: 'claude-sonnet-4-6', stream: false, error: null, traceId: null, fallbackFrom: null, truncated: false })
    expect(c.callId).toMatch(/^[0-9a-f-]{36}$/)
    expect(c.request.prompt).toEqual([
      { role: 'system', content: '너는 품질 담당자를 돕는다.' },
      { role: 'user', content: [{ type: 'text', text: '부적합 내용을 정리해 줘' }] },
    ])
    expect(c.request).toMatchObject({ maxOutputTokens: 800, temperature: 0.2 })
    expect(c.request.tools).toEqual([
      expect.objectContaining({ type: 'function', name: 'stock', description: '재고를 읽는다' }),
    ])
    expect(c.response?.content).toEqual([{ type: 'text', text: '답' }])
    expect(c.response?.finishReason).toBe('stop')
    expect(c.response?.usage).toMatchObject({ inputTokens: 1000, outputTokens: 200 })
    expect(c.latencyMs).toBeGreaterThanOrEqual(0)
    expect(Date.parse(c.at)).not.toBeNaN()
  })

  it('stream: 생각 · 글 · 도구 부름을 모아 끝에서 한 번 남긴다', async () => {
    const model = wrapLanguageModel({ model: streamModel(), middleware: callRecordMiddleware(tag) })
    const r = streamText({ model, prompt: 'p' })
    expect(await r.text).toBe('가나')
    expect(seen).toHaveLength(1)
    expect(seen[0].stream).toBe(true)
    expect(seen[0].response?.content).toEqual([
      { type: 'reasoning', text: '생각' },
      { type: 'text', text: '가나' },
      { type: 'tool-call', toolCallId: 't1', toolName: 'stock', input: '{"name":"에탄올"}' },
    ])
    expect(seen[0].response?.finishReason).toBe('tool-calls')
  })

  it('stream: 중간에 취소하면 남기지 않는다', async () => {
    const model = wrapLanguageModel({ model: streamModel(), middleware: callRecordMiddleware(tag) })
    const { stream } = await model.doStream({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'p' }] }] })
    const reader = stream.getReader()
    await reader.read()
    await reader.cancel()
    expect(seen).toHaveLength(0)
  })

  it('오류도 한 건으로 남기고 오류는 그대로 던진다', async () => {
    const model = wrapLanguageModel({ model: failModel(), middleware: callRecordMiddleware(tag) })
    await expect(model.doGenerate({ prompt: [{ role: 'user', content: [{ type: 'text', text: 'p' }] }] })).rejects.toThrow('서버 오류')
    expect(seen).toHaveLength(1)
    expect(seen[0].response).toBeNull()
    expect(seen[0].error).toMatchObject({ message: '서버 오류', statusCode: 529 })
    expect(seen[0].request.prompt).toEqual([{ role: 'user', content: [{ type: 'text', text: 'p' }] }])
  })

  it('묶음: withAiTrace 안의 호출은 같은 묶음 번호와 꼬리표를 받는다', async () => {
    const model = wrapLanguageModel({ model: genModel(), middleware: callRecordMiddleware(tag) })
    let inside: string | null = null
    await withAiTrace({ tenantId: 'org-1', feature: 'guide.draft' }, async () => {
      inside = currentAiTraceId()
      await generateText({ model, prompt: 'a' })
      await withAiTrace({ recordId: 'CAPA-1' }, () => generateText({ model, prompt: 'b' }))
    })
    expect(inside).toMatch(/^[0-9a-f-]{36}$/)
    expect(currentAiTraceId()).toBeNull()
    expect(seen.map((s) => s.traceId)).toEqual([inside, inside])
    expect(seen[0].context).toEqual({ tenantId: 'org-1', feature: 'guide.draft' })
    // 안쪽 묶음은 번호를 이어받고 꼬리표를 더한다
    expect(seen[1].context).toEqual({ tenantId: 'org-1', feature: 'guide.draft', recordId: 'CAPA-1' })
  })

  it('묶음 번호를 넘기면 그 번호로 이어 쓴다', async () => {
    const model = wrapLanguageModel({ model: genModel(), middleware: callRecordMiddleware(tag) })
    await withAiTrace({ feature: 'x' }, () => generateText({ model, prompt: 'a' }), { traceId: '11111111-1111-4111-8111-111111111111' })
    expect(seen[0].traceId).toBe('11111111-1111-4111-8111-111111111111')
  })

  it('작업 이름을 붙인다', async () => {
    const model = wrapLanguageModel({ model: genModel(), middleware: callRecordMiddleware(tag) })
    await withAiOperation('capa.assist', () => generateText({ model, prompt: 'p' }))
    expect(seen[0].operation).toBe('capa.assist')
  })

  it('파일 · 그림 조각은 바이트 대신 종류 · 크기 · 지문만 남긴다', async () => {
    const model = wrapLanguageModel({ model: genModel(), middleware: callRecordMiddleware(tag) })
    const bytes = new Uint8Array([1, 2, 3, 4])
    await generateText({
      model,
      messages: [{ role: 'user', content: [{ type: 'text', text: '이 그림' }, { type: 'file', data: bytes, mediaType: 'image/png' }] }],
    })
    const part = (seen[0].request.prompt as Array<{ content: unknown[] }>)[0].content[1] as Record<string, unknown>
    expect(part).toMatchObject({ type: 'file', mediaType: 'image/png' })
    expect(part.data).toEqual({ omitted: 'bytes', bytes: 4, sha256: '9f64a747e1b97f131fabb6b447296c9b6f0201e79fb3c5356e6c77e89b6a806a' })
  })

  it('너무 긴 글은 줄이고 잘림 표시를 단다', async () => {
    const model = wrapLanguageModel({ model: genModel(), middleware: callRecordMiddleware(tag) })
    const long = '가'.repeat(CALL_RECORD_MAX_CHARS + 10)
    await generateText({ model, prompt: long })
    expect(seen[0].truncated).toBe(true)
    expect(JSON.stringify(seen[0]).length).toBeLessThanOrEqual(CALL_RECORD_MAX_CHARS + 2000)
  })

  it('기록 함수가 던져도 AI 결과는 그대로 온다', async () => {
    setCallSink(() => {
      throw new Error('창구 죽음')
    })
    const model = wrapLanguageModel({ model: genModel(), middleware: callRecordMiddleware(tag) })
    expect((await generateText({ model, prompt: 'p' })).text).toBe('답')
  })

  it('기록 함수가 멈춰도 2초 안에 끝난다', async () => {
    setCallSink(() => new Promise<void>(() => {}))
    const model = wrapLanguageModel({ model: genModel(), middleware: callRecordMiddleware(tag) })
    const t0 = Date.now()
    await generateText({ model, prompt: 'p' })
    expect(Date.now() - t0).toBeLessThan(2600)
  }, 5000)

  it('기록 함수가 없으면 아무 일도 하지 않는다', async () => {
    setCallSink(undefined)
    const model = wrapLanguageModel({ model: genModel(), middleware: callRecordMiddleware(tag) })
    expect((await generateText({ model, prompt: 'p' })).text).toBe('답')
    expect(seen).toHaveLength(0)
  })
})
