import type { StreamHandler } from './types';

/**
 * 流式展示回调的触发步长:累计文本每新增这么多字才推送一次编辑。
 * 此前是 30 字——每次编辑都是一次 Telegram API 调用、计一次外部
 * subrequest,而免费版单 invocation 上限只有 50 次,4000 字答案光编辑
 * 就 130+ 次,处理在生成中途就撞爆上限(2026-12-04 15:31 实测)。
 * 300 字下常规 4000 字答案的编辑约 13 次,给投递与生成留足预算;
 * 展示粒度变粗但仍是打字机效果,最终全文由定稿投递保证完整。
 */
export const STREAM_UPDATE_STEP = 300;

/**
 * 流式消费的无活动超时(毫秒):上游 SSE 在这段时间内没有任何新 chunk
 * (连接还开着、就是不吐字,聚合供应商/代理层常见)就判定流已停滞并中止
 * 消费。此前全链路没有任何看门狗——唯一的 AbortSignal 来自
 * chatCompleteApiTimeout 且默认 0(不限),流一挂 webhook 就无限等下去,
 * 最终投递永不执行,Telegram 里的流式占位消息永久残留「...」。
 */
export const STREAM_INACTIVITY_TIMEOUT_MS = 60_000;

export interface ConsumeStreamOptions {
    /** 无活动超时(毫秒),<=0 表示不启用看门狗;默认 STREAM_INACTIVITY_TIMEOUT_MS */
    inactivityTimeoutMs?: number;
    /** 流因无活动超时被中止时回调(调用方据此按截断处理:续写/附注记) */
    onInactivityTimeout?: () => void;
}

/**
 * 执行一次 onStream 展示回调,并用无活动截止给这次等待封顶。
 * 此前回调是同步 await 的:core 的流式回调内部 await 着 Telegram 编辑
 * 请求,而看门狗只竞速 iterator.next(),回调 await 期间根本不计时——
 * 一次 editMessageText 停滞(连接挂住)就能把整轮永久冻死,流看门狗、
 * LLM 总超时都救不回(2026-12-04 13:46 实测卡死即此形态)。
 * 超时后的处理选择「跳过本次编辑、继续消费」而不是按流停滞中止:
 * onStream 只是展示层,挂死不该中止生成本身——若按停滞处理,上层会
 * 误判回答没写完而触发续写轮;全文最终由收尾投递独立落上。被跳过的
 * 回调挂 catch 防未处理 rejection,其底层 Telegram 请求另有单请求
 * 超时兜底,不会永久悬挂。回调在截止内抛错则照旧向上抛(保持原有
 * 错误语义);看门狗未启用(<=0)时退化为普通 await。
 */
async function emitWithWatchdog(onStream: StreamHandler, payload: string, timeoutMs: number): Promise<void> {
    const emitPromise = (async () => onStream(payload))();
    if (timeoutMs <= 0) {
        await emitPromise;
        return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<null>(resolve => {
        timer = setTimeout(() => resolve(null), timeoutMs);
    });
    const raced = await Promise.race([emitPromise.then(() => true as const), timeoutPromise]);
    clearTimeout(timer);
    if (raced === null) {
        emitPromise.catch(() => {});
        console.error(
            `[stream] onStream callback did not settle within ${timeoutMs}ms; skipping this display update and continuing`,
        );
    }
}

/**
 * 消费文本增量流,返回完整文本。onStream 收到的是"当前累计文本 + 省略号",
 * minIntervalMs 限制两次回调的最小间隔(0 表示不限制)。
 * 超时中断(AbortError)保留已生成的部分静默返回;其它错误保留部分并附加错误信息。
 * 无活动超时中止时保留已生成部分返回,并通过 onInactivityTimeout 通知调用方
 * (不附加 Error 文本——这不是内容错误,后续按截断流程处理)。
 */
export async function consumeTextStream(
    stream: AsyncIterable<string>,
    onStream: StreamHandler,
    minIntervalMs = 0,
    options: ConsumeStreamOptions = {},
): Promise<string> {
    const inactivityTimeoutMs = options.inactivityTimeoutMs ?? STREAM_INACTIVITY_TIMEOUT_MS;
    let text = '';
    let emitted = 0;
    let lastEmitAt = 0;
    let stalled = false;
    const iterator = stream[Symbol.asyncIterator]();
    try {
        for (;;) {
            const nextPromise = iterator.next();
            let result: IteratorResult<string>;
            if (inactivityTimeoutMs > 0) {
                let timer: ReturnType<typeof setTimeout> | undefined;
                const timeoutPromise = new Promise<null>(resolve => {
                    timer = setTimeout(() => resolve(null), inactivityTimeoutMs);
                });
                const raced = await Promise.race([nextPromise, timeoutPromise]);
                clearTimeout(timer);
                if (raced === null) {
                    // 流停滞:放弃等待这一 chunk。挂起的 next() 之后可能才
                    // settle/reject,先挂上 catch 避免未处理 rejection;再尽力
                    // 通知生成器收尾(其内部的 reader.read() 若永不 settle,
                    // return() 也只能排队,故不 await、失败静默)。
                    nextPromise.catch(() => {});
                    try {
                        Promise.resolve(iterator.return?.()).catch(() => {});
                    } catch {
                        // 生成器收尾失败不影响已累积文本的交付
                    }
                    stalled = true;
                    break;
                }
                result = raced;
            } else {
                result = await nextPromise;
            }
            if (result.done) {
                break;
            }
            text += result.value;
            const now = Date.now();
            if (text.length - emitted < STREAM_UPDATE_STEP || now - lastEmitAt < minIntervalMs) {
                continue;
            }
            emitted = text.length;
            lastEmitAt = now;
            await emitWithWatchdog(onStream, `${text}\n...`, inactivityTimeoutMs);
        }
    } catch (e) {
        // 超时/主动中断不是内容错误,不要写入历史
        if ((e as Error)?.name !== 'AbortError') {
            text += `\nError: ${(e as Error).message}`;
        }
    }
    if (stalled) {
        options.onInactivityTimeout?.();
    }
    return text;
}
