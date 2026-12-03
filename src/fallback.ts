// =============================================================================
// 넘김: 1차 제공자가 장애면 같은 역할의 다른 회사 모델로 «한 번 더»
// =============================================================================
// 2026-12-03 오너 지시: 클로드와 챗GPT 를 바탕으로 지원되게, 상용 AI 한 곳에 대한 의존을 줄인다.
// Q-Atelier lib/ai/failover.ts(2026-08-25, 잔액 소진 사고)와 같은 원칙을 라이브러리로 옮긴다.
//
// ① 건강할 때의 동작을 바꾸지 않는다. 1차가 성공하면 백업은 만들지도 않는다.
// ② 우리 잘못은 넘기지 않는다. 요청 오류 · 인증 · 꼴 검증 · 취소는 다시 해도 같다.
//    제공자 쪽 장애(한도 · 과부하 · 서버 오류 · 잔액 · 네트워크)일 때만 넘긴다.
// ③ 백업까지 실패하면 1차 오류를 그대로 던진다. 호출 측 진단이 옛날과 같게.
// ④ 스트림은 «열기 전» 실패만 넘긴다. 이미 글이 나가기 시작했으면 섞지 않는다.
//
// 🔴 기본은 꺼져 있다(configure({ fallback: true }) 일 때만). 백업 회사로 고객 질문이 나가므로,
//    그 제품의 처리방침 위탁 표에 백업 회사가 있을 때만 켤 것.

import type { wrapLanguageModel } from 'ai'

type LanguageModelV3 = ReturnType<typeof wrapLanguageModel>

const OUTAGE_TEXT = /credit balance|insufficient_quota|billing|exceeded your current quota|overloaded/i
const NETWORK_TEXT = /fetch failed|cannot connect|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|network/i

/** 제공자 쪽 장애로 보아 다른 회사로 넘어갈 만한 오류인가. */
export function isProviderOutage(err: unknown): boolean {
  const e = err as { name?: unknown; statusCode?: unknown; isRetryable?: unknown; message?: unknown; responseBody?: unknown } | null
  if (!e || typeof e !== 'object') return false
  if (e.name === 'AbortError' || e.name === 'TimeoutError') return false
  const text = `${typeof e.message === 'string' ? e.message : ''} ${typeof e.responseBody === 'string' ? e.responseBody : ''}`
  const code = typeof e.statusCode === 'number' ? e.statusCode : null
  if (code !== null) {
    if (code === 429 || code >= 500) return true
    if ((code === 400 || code === 402 || code === 403) && OUTAGE_TEXT.test(text)) return true
    return false
  }
  if (e.isRetryable === true) return true
  return NETWORK_TEXT.test(text)
}

/**
 * 1차 모델을 감싼다. makeBackup 은 넘길 때에만 부른다(키가 없으면 null 을 돌려줄 것).
 */
export function fallbackModel(primary: LanguageModelV3, makeBackup: () => LanguageModelV3 | null): LanguageModelV3 {
  async function attempt<T>(run: (m: LanguageModelV3) => PromiseLike<T>): Promise<T> {
    try {
      return await run(primary)
    } catch (first) {
      if (!isProviderOutage(first)) throw first
      const backup = makeBackup()
      if (!backup) throw first
      try {
        return await run(backup)
      } catch {
        throw first
      }
    }
  }
  return {
    specificationVersion: 'v3',
    get provider() {
      return primary.provider
    },
    get modelId() {
      return primary.modelId
    },
    get supportedUrls() {
      return primary.supportedUrls
    },
    doGenerate: (options) => attempt((m) => m.doGenerate(options)),
    doStream: (options) => attempt((m) => m.doStream(options)),
  }
}
