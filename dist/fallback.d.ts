import type { wrapLanguageModel } from 'ai';
type LanguageModelV3 = ReturnType<typeof wrapLanguageModel>;
/** 제공자 쪽 장애로 보아 다른 회사로 넘어갈 만한 오류인가. */
export declare function isProviderOutage(err: unknown): boolean;
/**
 * 1차 모델을 감싼다. makeBackup 은 넘길 때에만 부른다(키가 없으면 null 을 돌려줄 것).
 */
export declare function fallbackModel(primary: LanguageModelV3, makeBackup: () => LanguageModelV3 | null): LanguageModelV3;
export {};
//# sourceMappingURL=fallback.d.ts.map