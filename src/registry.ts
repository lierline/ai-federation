// =============================================================================
// 모델 등록부 · 모든 제품의 모델 이름은 여기 한 곳에서만 정한다
// =============================================================================
// 2026-09-30 오너 지시: 모든 제품의 AI 호출을 이 라이브러리 하나로 모은다.
// 제품 코드에는 모델 이름을 쓰지 않고 «역할» 만 쓴다. 모델을 바꿀 때는 이 표만 고친다.
//
// 역할
//   fast            짧은 추출 · 분류 · 도움말. 싸고 빠른 것
//   draft           판단이 조금 더 필요한 초안 · 종합
//   head            여러 초안 · 답을 모아 최종본을 만드는 상위 모델
//   worker.claude   3사 병렬(판단 · 생성)의 Claude 몫
//   worker.openai   3사 병렬의 GPT 몫
//   worker.gemini   3사 병렬의 Gemini 몫
//   embed.small     임베딩 1536차원(text-embedding-3-small)
//   embed.large     임베딩(text-embedding-3-large, 차원은 호출 측이 정함)
//
// 🔴 임베딩 역할은 모델을 바꾸면 저장된 벡터와 새 질의 벡터가 서로 안 맞는다.
//    바꿀 때는 저장 벡터를 다시 만드는 일과 한 묶음으로 해야 한다.
//
// 운영 화면에서 고른 값(setModelOverrides)이 가장 먼저 이긴다. 다음이 환경변수:
// AIFED_MODEL_<역할>(점은 밑줄, 대문자)
//   예: AIFED_MODEL_HEAD=claude-opus-4-8(되돌리기) · AIFED_MODEL_WORKER_OPENAI=gpt-6-luna
// 예전 이름(CLAUDE_MODEL · OPENAI_MODEL · GEMINI_MODEL · HEAD_MODEL)도 계속 읽는다.

export type Provider = 'anthropic' | 'openai' | 'google'

export const TEXT_ROLES = [
  'fast',
  'draft',
  'head',
  'worker.claude',
  'worker.openai',
  'worker.gemini',
] as const
export type TextRole = (typeof TEXT_ROLES)[number]

export const EMBED_ROLES = ['embed.small', 'embed.large'] as const
export type EmbedRole = (typeof EMBED_ROLES)[number]

export type Role = TextRole | EmbedRole

export interface ModelSpec {
  provider: Provider
  id: string
}

/** 기본값. 모델 교체는 이 표에서 한다(평가 근거는 docs/model-eval-*.md). */
export const DEFAULT_MODELS: Record<Role, ModelSpec> = {
  fast: { provider: 'anthropic', id: 'claude-haiku-4-5-20251001' },
  // 2026-12-01: Sonnet 4.5(claude-sonnet-4-5-20250929)가 2026-11-30 퇴역해 API 가 404 를 줬다.
  // 같은 계열 · 같은 단가이고 기본으로 생각하지 않는 Sonnet 4.6 으로 바꿨다(초안 출력 한도 400 · 1,500 · 3,000
  // 을 생각 토큰이 먹지 않는다). Sonnet 5.5 는 2026-09-30 평가에서 위험도를 낮게 부른 일이 두 배라 초안에 두지 않는다.
  // 세 제품 호출 모양 그대로 버리는 호출 네 번으로 확인(docs/SESSION_LOG.md 2026-12-01). 105건 평가는 아직 안 했다.
  draft: { provider: 'anthropic', id: 'claude-sonnet-4-6' },
  // 2026-09-30 오너 결정: 관리자(head)는 Opus 5.5. 평가(docs/model-eval-2026-09-30.md)에서 맞힘은 4.8 과
  // 1건 차이, 건당 비용 약 1.7배. 새 Opus 가 나오면 올리고 비용 변화를 재서 보고한다(오너 지시).
  head: { provider: 'anthropic', id: 'claude-opus-5-5' },
  'worker.claude': { provider: 'anthropic', id: 'claude-haiku-4-5-20251001' },
  'worker.openai': { provider: 'openai', id: 'gpt-4o-mini' },
  'worker.gemini': { provider: 'google', id: 'gemini-2.5-flash' },
  'embed.small': { provider: 'openai', id: 'text-embedding-3-small' },
  'embed.large': { provider: 'openai', id: 'text-embedding-3-large' },
}

const LEGACY_ENV: Partial<Record<Role, string>> = {
  'worker.claude': 'CLAUDE_MODEL',
  'worker.openai': 'OPENAI_MODEL',
  'worker.gemini': 'GEMINI_MODEL',
  head: 'HEAD_MODEL',
}

export function envNameFor(role: Role): string {
  return `AIFED_MODEL_${role.replace(/\./g, '_').toUpperCase()}`
}

// ── 검증된 모델 목록 ─────────────────────────────────────────────────────────
// 운영 화면에서 고를 수 있는 모델은 여기 있는 것뿐이다. 새 모델은 평가(docs/model-eval-*.md)를
// 거친 뒤 여기에 더한다(2026-09-30 오너 지시: 새 판이 나오면 올리고 비용 변화를 재서 보고).
// 단가는 USD / 100만 토큰(입력 · 출력), 각 사 공식 가격표 2026-09-30.
// 임베딩은 넣지 않는다. 저장된 벡터와 묶여 있어 화면에서 바꾸면 검색이 조용히 틀린다.

export interface CatalogEntry {
  id: string
  label: string
  provider: Provider
  price: { input: number; output: number }
  /** 기본으로 생각하는 모델이면 같은 일에 출력 토큰을 더 쓴다(단가만 보고 고르면 안 됨). */
  thinks?: boolean
}

export const MODEL_CATALOG: readonly CatalogEntry[] = [
  { id: 'claude-haiku-4-5-20251001', label: 'Claude Haiku 4.5', provider: 'anthropic', price: { input: 1, output: 5 } },
  // 프롬프트 10만 토큰 이하 단가. 넘으면 입력 $0.5 · 출력 $2.5 로 5배(공식 가격표 2026-10-08).
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', provider: 'anthropic', price: { input: 0.1, output: 0.5 }, thinks: true },
  // Sonnet 4.5 는 2026-11-30 퇴역해 목록에서 뺐다(화면에 남아 있던 값은 버려지고 기본값으로 돈다). 옛 기록의 단가는 cost.ts.
  { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', provider: 'anthropic', price: { input: 3, output: 15 } },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', provider: 'anthropic', price: { input: 2, output: 10 }, thinks: true },
  { id: 'claude-opus-4-8', label: 'Claude Opus 4.8', provider: 'anthropic', price: { input: 5, output: 25 } },
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', provider: 'anthropic', price: { input: 4, output: 20 }, thinks: true },
  { id: 'claude-fable-5-1', label: 'Claude Fable 5.1', provider: 'anthropic', price: { input: 10, output: 50 }, thinks: true },
  // 평가 전(2026-11-30 점검, 오너 결정: 목록에만). 관리자 단계 건당 Opus 5.5 의 약 2.5배.
  { id: 'claude-fable-5-2', label: 'Claude Fable 5.2', provider: 'anthropic', price: { input: 8, output: 40 }, thinks: true },
  { id: 'gpt-4o-mini', label: 'GPT-4o mini', provider: 'openai', price: { input: 0.15, output: 0.6 } },
  { id: 'gpt-6-luna', label: 'GPT-6 Luna', provider: 'openai', price: { input: 0.1, output: 0.5 } },
  // 272K 토큰 초과 프롬프트는 입력 $2 · 출력 $7.5. temperature 거절(providers.ts openaiGuard). 평가 전(2026-11-03 점검).
  { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', provider: 'openai', price: { input: 1, output: 5 }, thinks: true },
  { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol', provider: 'openai', price: { input: 2, output: 10 } },
  // 272K 토큰 초과 프롬프트는 입력 $4 · 출력 $15. temperature 거절(providers.ts openaiGuard). 평가 전(2026-11-30 점검).
  { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', provider: 'openai', price: { input: 2, output: 10 } },
  { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash', provider: 'google', price: { input: 0.3, output: 2.5 } },
  { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', provider: 'google', price: { input: 1.5, output: 7.5 } },
  // Gemini 4 셋은 평가 전(2026-11-30 점검). 기본으로 생각해 출력 상한 1,200 이면 잘리거나 빈 글이 난다.
  { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', provider: 'google', price: { input: 1.5, output: 7.5 }, thinks: true },
  { id: 'gemini-4-neon', label: 'Gemini 4 Neon', provider: 'google', price: { input: 3, output: 15 }, thinks: true },
  // 2026-12-01 부터 단가 두 배(공식 가격표). 12월 값으로 적는다. 실측은 아직 없다.
  { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', provider: 'google', price: { input: 4, output: 20 }, thinks: true },
]

/** 역할이 고를 수 있는 모델(역할의 제공자와 같은 것만). 임베딩 역할은 빈 목록. */
export function catalogFor(role: Role): CatalogEntry[] {
  if (!(TEXT_ROLES as readonly string[]).includes(role)) return []
  return MODEL_CATALOG.filter((m) => m.provider === DEFAULT_MODELS[role].provider)
}

export function catalogEntry(id: string): CatalogEntry | undefined {
  return MODEL_CATALOG.find((m) => m.id === id)
}

// ── 운영 화면에서 고른 값 ────────────────────────────────────────────────────
// 제품이 DB 에서 읽어 넣는다(setModelOverrides). 목록에 없는 값 · 제공자가 다른 값은 무시한다.
// 우선순위: 운영 화면 > 환경변수 > 기본값.

let overrides: Partial<Record<TextRole, string>> = {}

export function setModelOverrides(next: Partial<Record<TextRole, string>>): void {
  const clean: Partial<Record<TextRole, string>> = {}
  for (const role of TEXT_ROLES) {
    const id = next[role]?.trim()
    if (id && catalogFor(role).some((m) => m.id === id)) clean[role] = id
  }
  overrides = clean
}

export function modelOverrides(): Partial<Record<TextRole, string>> {
  return { ...overrides }
}

function envOverride(role: Role): string {
  const legacy = LEGACY_ENV[role]
  return process.env[envNameFor(role)]?.trim() || (legacy ? process.env[legacy]?.trim() : '') || ''
}

/** 역할의 모델이 어디서 왔는가. 운영 화면이 «지금 무엇이 이기고 있는지» 를 보여 줄 때 쓴다. */
export function modelSource(role: Role): 'screen' | 'env' | 'default' {
  if ((overrides as Partial<Record<Role, string>>)[role]) return 'screen'
  return envOverride(role) ? 'env' : 'default'
}

/** 역할의 모델. 운영 화면 값 > 환경변수 > 기본값. 제공자는 역할이 정한다. */
export function modelFor(role: Role): ModelSpec {
  const base = DEFAULT_MODELS[role]
  const override = (overrides as Partial<Record<Role, string>>)[role] || envOverride(role)
  return override ? { provider: base.provider, id: override } : base
}

export function modelId(role: Role): string {
  return modelFor(role).id
}

// ── 넘김 백업 모델(2026-12-03) ───────────────────────────────────────────────
// 1차(Claude)가 제공자 장애일 때 한 번 더 부를 다른 회사 모델. 제품이 configure({ fallback: true }) 일 때만 쓴다.
// 고른 까닭: 둘 다 기본으로 생각하지 않고 temperature 를 받아, 호출 측 출력 한도 · 설정이 그대로 먹는다.
// gpt-6.1-sol 은 2026-09-30 재채점 심사로 쓴 모델이다. 백업 역할로는 평가 전이다.
// 환경변수 AIFED_FALLBACK_<역할>(예: AIFED_FALLBACK_DRAFT)로 목록 안의 모델로 바꿀 수 있다.
const FALLBACK_MODELS: Partial<Record<TextRole, ModelSpec>> = {
  fast: { provider: 'openai', id: 'gpt-4o-mini' },
  draft: { provider: 'openai', id: 'gpt-6.1-sol' },
  head: { provider: 'openai', id: 'gpt-6.1-sol' },
}

/** 역할의 백업 모델. 없으면 null. 환경변수 값이 목록에 없거나 1차와 같은 회사면 기본값. */
export function fallbackFor(role: Role): ModelSpec | null {
  const base = FALLBACK_MODELS[role as TextRole]
  if (!base) return null
  const id = process.env[`AIFED_FALLBACK_${role.replace(/\./g, '_').toUpperCase()}`]?.trim()
  const entry = id ? catalogEntry(id) : undefined
  if (entry && entry.provider !== DEFAULT_MODELS[role].provider) return { provider: entry.provider, id: entry.id }
  return base
}

/** 지금 쓰는 역할별 모델 전부. 상태판 · 기록용. */
export function currentModels(): Record<Role, ModelSpec> {
  return Object.fromEntries(
    ([...TEXT_ROLES, ...EMBED_ROLES] as Role[]).map((r) => [r, modelFor(r)]),
  ) as Record<Role, ModelSpec>
}
