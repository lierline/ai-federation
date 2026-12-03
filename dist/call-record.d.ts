import type { LanguageModelMiddleware } from 'ai';
export type CallContext = Record<string, string | number | boolean | null>;
export interface CallRecord {
    /** 이 호출 한 건의 번호 */
    callId: string;
    /** 사용자 행동 하나(초안 하나, 질문 하나)로 묶은 번호. withAiTrace 밖이면 null */
    traceId: string | null;
    /** 부르기 시작한 시각(ISO) */
    at: string;
    role: string | null;
    provider: 'anthropic' | 'openai' | 'google' | 'gateway';
    model: string;
    operation: string | null;
    /** 제품이 붙인 꼬리표(회사 · 사람 · 기능 · 기록 종류 · 기록 번호 등) */
    context: CallContext | null;
    /** 넘김으로 부른 호출이면 원래(1차) 모델 */
    fallbackFrom: string | null;
    stream: boolean;
    /** 회사로 보낸 요청: 지시문 · 대화 · 도구 결과 · 도구 설명 · 설정 */
    request: {
        prompt: unknown;
        tools: unknown;
        toolChoice: unknown;
        responseFormat: unknown;
        maxOutputTokens: number | null;
        temperature: number | null;
        topP: number | null;
        topK: number | null;
        stopSequences: string[] | null;
        seed: number | null;
        providerOptions: unknown;
    };
    /** 받은 답. 실패면 null */
    response: {
        content: unknown;
        finishReason: string | null;
        usage: {
            inputTokens: number;
            outputTokens: number;
            reasoningTokens: number | null;
            cacheReadTokens: number | null;
        };
        responseModel: string | null;
    } | null;
    error: {
        name: string;
        message: string;
        statusCode: number | null;
    } | null;
    latencyMs: number;
    /** 너무 길어 일부 글을 줄였는가 */
    truncated: boolean;
}
export type RecordCall = (r: CallRecord) => Promise<void> | void;
export interface CallTag {
    provider: CallRecord['provider'];
    model: string;
    role: string | null;
    fallbackFrom?: string | null;
}
/** 한 건(JSON)의 글자 상한. 넘으면 가장 긴 글 조각부터 줄인다. */
export declare const CALL_RECORD_MAX_CHARS = 4000000;
/** configure() 가 부른다. undefined 면 남기지 않는다. */
export declare function setCallSink(fn: RecordCall | undefined): void;
/**
 * 이 안에서 부른 모델 호출에 같은 묶음 번호와 꼬리표를 붙인다.
 * 이미 묶음 안이면 번호를 이어받고 꼬리표를 더한다. traceId 를 넘기면 그 번호로 이어 쓴다.
 */
export declare function withAiTrace<T>(context: CallContext, fn: () => Promise<T>, opts?: {
    traceId?: string;
}): Promise<T>;
/** 지금 묶음 번호. 묶음 밖이면 null. 화면에 돌려주고, 저장할 때 결과를 이 번호로 잇는다. */
export declare function currentAiTraceId(): string | null;
/** 모델 객체를 감싸는 미들웨어. 맨 안쪽(모델 바로 앞)에 둘 것. */
export declare function callRecordMiddleware(tag: CallTag): LanguageModelMiddleware;
//# sourceMappingURL=call-record.d.ts.map