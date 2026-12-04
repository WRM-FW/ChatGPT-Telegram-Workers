/**
 * 按 invocation 维度的外部 subrequest 预算计数器。
 *
 * 平台事实(Cloudflare 官方文档 + 2026-12-04 线上日志双证):Workers 免费版
 * 单个 invocation 的外部 subrequest 上限是 50 次——每次 Telegram API 调用、
 * 每次 LLM/Tavily fetch 各算 1 次;KV/Queues 等内部服务走独立的 1000 额度、
 * 不占这 50。此前流式每 30 字编辑一次,4000 字答案 130+ 次编辑,处理在
 * 第 27 秒就撞爆上限(日志原文 `Too many subrequests by single Worker
 * invocation`),此后连投递重试都发不出去。
 *
 * 计数口径:本计数器只计 Telegram Bot API 调用——计数点收敛在
 * APIClientBase.request(),所有 Bot API 方法(含 getFile、sendChatAction)
 * 都经此一处。LLM/Tavily 的 fetch 不经 telegram 包、不入此计数,而是按
 * GENERATION_SUBREQUEST_RESERVE 预留固定额度:一轮生成的 fetch 次数有界
 * (首轮补全 1 + 工具搜索 ≤3 + 流式补全 1 + DSML 追加轮 ≤2 + 续写 1 +
 * 强制搜索 1,合计 ≤9),预留 12 足够覆盖。投递侧可用额度 =
 * DELIVERY_SUBREQUEST_BUDGET = 50 − 12 = 38,计数达到它即停本跳投递、
 * 转队列续跑(见 core 的 delivery-continuation)。
 *
 * 状态是模块级变量(与 transport.ts 的传输配置同一模式):consumer 在每跳
 * 开始时 begin、结束时 end;webhook 等未 begin 的路径计数不生效
 * (isSubrequestBudgetActive 为 false、reached 恒 false),行为与原来一致。
 * 注意同一 isolate 内并发 invocation 会共享计数,计数在并发下是近似值;
 * Telegram 更新以串行处理为主(batch size 1),近似可接受。
 */

/** 平台对单个 invocation 的外部 subrequest 上限(Workers 免费版) */
export const PLATFORM_SUBREQUEST_LIMIT = 50;

/** 为生成阶段(LLM 补全 + Tavily 搜索)预留的 subrequest 额度,不入本计数、按上限估算 */
export const GENERATION_SUBREQUEST_RESERVE = 12;

/** 单个 invocation 内 Telegram 投递可用的 subrequest 预算(计数器默认上限) */
export const DELIVERY_SUBREQUEST_BUDGET = PLATFORM_SUBREQUEST_LIMIT - GENERATION_SUBREQUEST_RESERVE;

interface BudgetState {
    limit: number;
    used: number;
}

let state: BudgetState | null = null;

/** 在一跳处理开始时启用预算计数(重复调用即重置计数) */
export function beginSubrequestBudget(limit: number = DELIVERY_SUBREQUEST_BUDGET): void {
    state = { limit, used: 0 };
}

/** 处理结束时停用计数,避免状态泄漏到同 isolate 的后续无关 invocation */
export function endSubrequestBudget(): void {
    state = null;
}

export function isSubrequestBudgetActive(): boolean {
    return state !== null;
}

/** 记一次外部 subrequest(由 Telegram API 客户端在每次请求时调用);未启用预算时无操作 */
export function countSubrequest(): void {
    if (state) {
        state.used++;
    }
}

/** 本跳已用的 Telegram API 调用次数;未启用预算时为 0 */
export function subrequestsUsed(): number {
    return state?.used ?? 0;
}

/** 本跳投递预算是否已用满;未启用预算时恒为 false(不干预既有路径) */
export function subrequestBudgetReached(): boolean {
    return state !== null && state.used >= state.limit;
}
