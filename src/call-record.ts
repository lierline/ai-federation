// =============================================================================
// 호출 기록: 모델을 부를 때마다 «보낸 요청 전체» 와 «받은 답 전체» 를 한 건
// =============================================================================
// 2026-12-03 오너 지시: 상용 AI 의 답과 «어떤 꼴로 질문을 던지는지» 를 함께 쌓아 두고,
// 나중에 오너가 가공해 로컬 AI 교육의 참고 자료로 쓴다(학습은 지금 하지 않는다).
//
// 라이브러리는 기록을 «어디에 둘지» 모른다. 제품이 configure({ recordCall }) 로 넘긴 함수를 부른다.
// 보안 때문에 제품은 자기 DB 에만 쓴다(설계: Q-Atelier docs/superpowers/specs/2026-12-03-ai-corpus-design.md).
//
// 규칙은 사용 기록(usage-record.ts)과 같다.
//   · 서버리스는 응답 뒤 인스턴스를 얼리므로 호출 흐름 안에서 기다린다. 대신 2초 상한.
//   · 기록 함수가 던지거나 멈춰도 AI 결과는 그대로 돌려준다.
//   · 스트림은 끝 조각(finish)을 본 경우에만 남긴다(중간 취소는 남기지 않는다).
// 다른 점: 실패한 호출도 남긴다(보낸 요청은 그 자체로 자료다). 오류는 그대로 다시 던진다.
//
// 보낸 요청은 이 미들웨어보다 바깥의 안전장치(Claude · OpenAI 가드)를 지난 뒤의 꼴이다.
// 모델 객체를 감쌀 때 이 미들웨어를 «맨 안쪽(모델 바로 앞)» 에 둘 것.

import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, randomUUID } from 'node:crypto'
import type { LanguageModelMiddleware } from 'ai'
import { currentOperation } from './usage-record.js'

export type CallContext = Record<string, string | number | boolean | null>

export interface CallRecord {
  /** 이 호출 한 건의 번호 */
  callId: string
  /** 사용자 행동 하나(초안 하나, 질문 하나)로 묶은 번호. withAiTrace 밖이면 null */
  traceId: string | null
  /** 부르기 시작한 시각(ISO) */
  at: string
  role: string | null
  provider: 'anthropic' | 'openai' | 'google' | 'gateway'
  model: string
  operation: string | null
  /** 제품이 붙인 꼬리표(회사 · 사람 · 기능 · 기록 종류 · 기록 번호 등) */
  context: CallContext | null
  /** 넘김으로 부른 호출이면 원래(1차) 모델 */
  fallbackFrom: string | null
  stream: boolean
  /** 회사로 보낸 요청: 지시문 · 대화 · 도구 결과 · 도구 설명 · 설정 */
  request: {
    prompt: unknown
    tools: unknown
    toolChoice: unknown
    responseFormat: unknown
    maxOutputTokens: number | null
    temperature: number | null
    topP: number | null
    topK: number | null
    stopSequences: string[] | null
    seed: number | null
    providerOptions: unknown
  }
  /** 받은 답. 실패면 null */
  response: {
    content: unknown
    finishReason: string | null
    usage: { inputTokens: number; outputTokens: number; reasoningTokens: number | null; cacheReadTokens: number | null }
    responseModel: string | null
  } | null
  error: { name: string; message: string; statusCode: number | null } | null
  latencyMs: number
  /** 너무 길어 일부 글을 줄였는가 */
  truncated: boolean
}

export type RecordCall = (r: CallRecord) => Promise<void> | void

export interface CallTag {
  provider: CallRecord['provider']
  model: string
  role: string | null
  fallbackFrom?: string | null
}

const LIMIT_MS = 2000
/** 한 건(JSON)의 글자 상한. 넘으면 가장 긴 글 조각부터 줄인다. */
export const CALL_RECORD_MAX_CHARS = 4_000_000
/** 줄일 때 글 조각 하나에 남기는 글자 수 */
const KEEP_CHARS = 20_000

let sink: RecordCall | undefined

/** configure() 가 부른다. undefined 면 남기지 않는다. */
export function setCallSink(fn: RecordCall | undefined): void {
  sink = fn
}

// ── 묶음 ────────────────────────────────────────────────────────────────────

interface TraceState {
  traceId: string
  context: CallContext
}

const traceStore = new AsyncLocalStorage<TraceState>()

/**
 * 이 안에서 부른 모델 호출에 같은 묶음 번호와 꼬리표를 붙인다.
 * 이미 묶음 안이면 번호를 이어받고 꼬리표를 더한다. traceId 를 넘기면 그 번호로 이어 쓴다.
 */
export function withAiTrace<T>(context: CallContext, fn: () => Promise<T>, opts?: { traceId?: string }): Promise<T> {
  const outer = traceStore.getStore()
  const state: TraceState = {
    traceId: opts?.traceId ?? outer?.traceId ?? randomUUID(),
    context: { ...(outer?.context ?? {}), ...context },
  }
  return traceStore.run(state, fn)
}

/** 지금 묶음 번호. 묶음 밖이면 null. 화면에 돌려주고, 저장할 때 결과를 이 번호로 잇는다. */
export function currentAiTraceId(): string | null {
  return traceStore.getStore()?.traceId ?? null
}

// ── 다듬기: 바이트 빼기 · 길이 줄이기 ─────────────────────────────────────────

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function isBytes(v: unknown): v is Uint8Array | ArrayBuffer {
  return v instanceof Uint8Array || v instanceof ArrayBuffer
}

/** 파일 조각의 data: 바이트 · base64 를 빼고 종류 · 크기 · 지문만 남긴다. 주소(URL)는 그대로. */
function fileData(data: unknown): unknown {
  if (isBytes(data)) {
    const u = data instanceof Uint8Array ? data : new Uint8Array(data)
    return { omitted: 'bytes', bytes: u.byteLength, sha256: sha256(u) }
  }
  if (data instanceof URL) return data.toString()
  if (typeof data === 'string') {
    if (/^https?:\/\//.test(data)) return data
    const u = new TextEncoder().encode(data)
    return { omitted: 'base64', chars: data.length, sha256: sha256(u) }
  }
  return data
}

/** JSON 으로 담을 수 있는 꼴로 바꾼다. 파일 조각의 바이트는 뺀다. */
function plain(v: unknown): unknown {
  if (v === undefined) return undefined
  if (v === null || typeof v !== 'object') return v
  if (isBytes(v)) return fileData(v)
  if (v instanceof URL) return v.toString()
  if (v instanceof Date) return v.toISOString()
  if (Array.isArray(v)) return v.map((x) => (x === undefined ? null : plain(x)))
  const o = v as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const [k, x] of Object.entries(o)) {
    if (x === undefined || typeof x === 'function') continue
    out[k] = o.type === 'file' && k === 'data' ? fileData(x) : plain(x)
  }
  return out
}

/** 가장 긴 글 조각부터 KEEP_CHARS 로 줄여 상한 안에 넣는다. 줄였으면 true. */
function shrink(rec: CallRecord): boolean {
  if (JSON.stringify(rec).length <= CALL_RECORD_MAX_CHARS) return false
  const holders: Array<{ obj: Record<string, unknown> | unknown[]; key: string | number; len: number }> = []
  const walk = (v: unknown) => {
    if (!v || typeof v !== 'object') return
    const entries: Array<[string | number, unknown]> = Array.isArray(v) ? v.map((x, i) => [i, x]) : Object.entries(v)
    for (const [k, x] of entries) {
      if (typeof x === 'string' && x.length > KEEP_CHARS) holders.push({ obj: v as Record<string, unknown>, key: k, len: x.length })
      else walk(x)
    }
  }
  walk(rec.request)
  walk(rec.response)
  holders.sort((a, b) => b.len - a.len)
  for (const h of holders) {
    const s = (h.obj as Record<string | number, string>)[h.key]
    ;(h.obj as Record<string | number, string>)[h.key] = `${s.slice(0, KEEP_CHARS)}…[잘림: 원래 ${s.length}자]`
    if (JSON.stringify(rec).length <= CALL_RECORD_MAX_CHARS) break
  }
  return true
}

// ── 기록 만들기 ─────────────────────────────────────────────────────────────

type TokenCount = number | { total?: number } | undefined
function tokens(v: TokenCount): number {
  if (typeof v === 'number') return v
  return v?.total ?? 0
}
function reasonText(v: unknown): string | null {
  if (typeof v === 'string') return v
  if (v && typeof v === 'object' && 'unified' in v) return String((v as { unified: unknown }).unified)
  return null
}
function usageOf(u: Record<string, unknown> | undefined): NonNullable<CallRecord['response']>['usage'] {
  const out = u?.outputTokens as { reasoning?: number } | number | undefined
  const inp = u?.inputTokens as { cacheRead?: number } | number | undefined
  return {
    inputTokens: tokens(u?.inputTokens as TokenCount),
    outputTokens: tokens(u?.outputTokens as TokenCount),
    reasoningTokens: typeof out === 'object' && typeof out.reasoning === 'number' ? out.reasoning : null,
    cacheReadTokens: typeof inp === 'object' && typeof inp.cacheRead === 'number' ? inp.cacheRead : null,
  }
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function requestOf(params: Record<string, unknown>): CallRecord['request'] {
  return {
    prompt: plain(params.prompt) ?? null,
    tools: plain(params.tools) ?? null,
    toolChoice: plain(params.toolChoice) ?? null,
    responseFormat: plain(params.responseFormat) ?? null,
    maxOutputTokens: num(params.maxOutputTokens),
    temperature: num(params.temperature),
    topP: num(params.topP),
    topK: num(params.topK),
    stopSequences: Array.isArray(params.stopSequences) ? (params.stopSequences as string[]) : null,
    seed: num(params.seed),
    providerOptions: plain(params.providerOptions) ?? null,
  }
}

function errorOf(e: unknown): CallRecord['error'] {
  const err = e as { name?: unknown; message?: unknown; statusCode?: unknown }
  return {
    name: typeof err?.name === 'string' ? err.name : 'Error',
    message: typeof err?.message === 'string' ? err.message.slice(0, 4000) : String(e).slice(0, 4000),
    statusCode: typeof err?.statusCode === 'number' ? err.statusCode : null,
  }
}

interface Frame {
  tag: CallTag
  trace: TraceState | undefined
  operation: string | null
  at: string
  t0: number
  stream: boolean
  request: CallRecord['request']
}

function frame(tag: CallTag, params: unknown, stream: boolean): Frame {
  return {
    tag,
    trace: traceStore.getStore(),
    operation: currentOperation(),
    at: new Date().toISOString(),
    t0: Date.now(),
    stream,
    request: requestOf(params as Record<string, unknown>),
  }
}

function build(f: Frame, response: CallRecord['response'], error: CallRecord['error']): CallRecord {
  const rec: CallRecord = {
    callId: randomUUID(),
    traceId: f.trace?.traceId ?? null,
    at: f.at,
    role: f.tag.role,
    provider: f.tag.provider,
    model: f.tag.model,
    operation: f.operation,
    context: f.trace ? { ...f.trace.context } : null,
    fallbackFrom: f.tag.fallbackFrom ?? null,
    stream: f.stream,
    request: f.request,
    response,
    error,
    latencyMs: Date.now() - f.t0,
    truncated: false,
  }
  rec.truncated = shrink(rec)
  return rec
}

async function emit(make: () => CallRecord): Promise<void> {
  const fn = sink
  if (!fn) return
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const r = make()
    await Promise.race([
      Promise.resolve().then(() => fn(r)),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, LIMIT_MS)
      }),
    ])
  } catch (e) {
    console.warn('[ai-federation] 호출 기록을 남기지 못했습니다:', e instanceof Error ? e.message : e)
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** 스트림 조각을 모아 답 내용(content)으로 만든다. 처음 나온 차례대로. */
class StreamCollector {
  private order: Array<{ kind: 'text' | 'reasoning'; id: string } | { kind: 'other'; part: unknown }> = []
  private texts = new Map<string, { type: 'text' | 'reasoning'; text: string }>()

  push(chunk: Record<string, unknown>): void {
    const t = chunk.type
    if (t === 'text-start' || t === 'reasoning-start') {
      const kind = t === 'text-start' ? 'text' : 'reasoning'
      const key = `${kind}:${String(chunk.id)}`
      if (!this.texts.has(key)) {
        this.texts.set(key, { type: kind, text: '' })
        this.order.push({ kind, id: key })
      }
    } else if (t === 'text-delta' || t === 'reasoning-delta') {
      const kind = t === 'text-delta' ? 'text' : 'reasoning'
      const key = `${kind}:${String(chunk.id)}`
      let slot = this.texts.get(key)
      if (!slot) {
        slot = { type: kind, text: '' }
        this.texts.set(key, slot)
        this.order.push({ kind, id: key })
      }
      slot.text += String(chunk.delta ?? '')
    } else if (t === 'tool-call' || t === 'tool-result' || t === 'file' || t === 'source') {
      const { type, ...rest } = chunk
      this.order.push({ kind: 'other', part: plain({ type, ...rest }) })
    }
  }

  content(): unknown[] {
    return this.order.map((o) => (o.kind === 'other' ? o.part : { ...this.texts.get(o.id)! }))
  }
}

/** 모델 객체를 감싸는 미들웨어. 맨 안쪽(모델 바로 앞)에 둘 것. */
export function callRecordMiddleware(tag: CallTag): LanguageModelMiddleware {
  return {
    specificationVersion: 'v3',
    wrapGenerate: async ({ doGenerate, params }) => {
      if (!sink) return doGenerate()
      const f = frame(tag, params, false)
      let result: Awaited<ReturnType<typeof doGenerate>>
      try {
        result = await doGenerate()
      } catch (e) {
        await emit(() => build(f, null, errorOf(e)))
        throw e
      }
      await emit(() =>
        build(
          f,
          {
            content: plain(result.content) ?? [],
            finishReason: reasonText(result.finishReason),
            usage: usageOf(result.usage as unknown as Record<string, unknown>),
            responseModel: typeof result.response?.modelId === 'string' ? result.response.modelId : null,
          },
          null,
        ),
      )
      return result
    },
    wrapStream: async ({ doStream, params }) => {
      if (!sink) return doStream()
      const f = frame(tag, params, true)
      let opened: Awaited<ReturnType<typeof doStream>>
      try {
        opened = await doStream()
      } catch (e) {
        await emit(() => build(f, null, errorOf(e)))
        throw e
      }
      const { stream, ...rest } = opened
      const collector = new StreamCollector()
      let finish: Record<string, unknown> | undefined
      let responseModel: string | null = null
      let streamError: unknown
      const watched = stream.pipeThrough(
        new TransformStream({
          transform(chunk, controller) {
            const c = chunk as Record<string, unknown>
            if (c.type === 'finish') finish = c
            else if (c.type === 'error') streamError = c.error
            else if (c.type === 'response-metadata' && typeof c.modelId === 'string') responseModel = c.modelId
            else collector.push(c)
            controller.enqueue(chunk)
          },
          async flush() {
            if (!finish && streamError === undefined) return
            await emit(() =>
              build(
                f,
                finish
                  ? {
                      content: collector.content(),
                      finishReason: reasonText(finish.finishReason),
                      usage: usageOf(finish.usage as Record<string, unknown> | undefined),
                      responseModel,
                    }
                  : null,
                streamError === undefined ? null : errorOf(streamError),
              ),
            )
          },
        }),
      )
      return { ...rest, stream: watched }
    },
  }
}
