import type * as Telegram from 'telegram-bot-api-types';
import { ENV } from '@chatgpt-telegram-workers/config';
import {
    formatError,
    isNetworkDeliveryFailure,
    isNotModifiedDelivery,
    MessageSender,
    splitMessageText,
    subrequestBudgetReached,
    TELEGRAM_MESSAGE_LIMIT,
} from '@chatgpt-telegram-workers/telegram';

/**
 * 投递续跑:把「一篇长答案的投递」从单个 invocation 里解放出来。
 *
 * 背景(2026-12-04 线上实证):免费版单 invocation 外部 subrequest 上限
 * 50 次,长答案的流式编辑 + 渐进定稿 + 最终投递在同一跳里很容易撞爆;
 * 撞爆后每次 Telegram 调用(连重试)都即时失败,答案尾部永远发不出去。
 * 现在生成与投递都在 queue consumer 里跑(墙钟 15 分钟),投递再由
 * telegram 包的 subrequest 计数器守门:预算用满前主动停下,把「待投递
 * 全文 + 已投递游标」存入 KV 并往同一队列发一条 continuation 消息,
 * 下一跳带着全新的 50 次额度接着投递,可跨任意多跳直至投递完成。
 *
 * 游标就是 remainingText 本身:每投出一段就从剩余文本头部精确切掉该段
 * (按 splitMessageText 的首段长度推进,不做空白裁剪),续跑天然不重不漏;
 * continuation 跳内每段投出后立即回写 KV,本跳中途抛错被队列重投时也
 * 只会从已落账的游标继续,不会重复投递。
 */

/** 续跑状态在 KV 中的键前缀(走内部服务额度,不占外部 subrequest) */
const CONTINUATION_KEY_PREFIX = 'delivery:continuation:';

export function deliveryContinuationKey(id: string): string {
    return `${CONTINUATION_KEY_PREFIX}${id}`;
}

export function newDeliveryContinuationId(): string {
    return typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 一次投递中断后需要跨跳保留的全部状态(KV 中以 JSON 保存) */
export interface DeliveryContinuationState {
    version: 1;
    id: string;
    /** 机器人 token:续跑跳要靠它重建 MessageSender(与供应商 API Key 同存于本机器人自己的 KV,信任域相同) */
    token: string;
    chatId: number;
    /** 聊天类型(private/group/supergroup/channel):重建 MessageContext 的回复语义要用 */
    chatType: string;
    /** 群聊里回复目标(原用户消息 id);私聊为 null */
    replyToMessageId: number | null;
    /** 下一段应编辑的消息 id(尚在编辑占位消息时);为 null 表示后续段一律新发消息 */
    editMessageId: number | null;
    /** 下一段是否仍是最终投递的「首段」(首段可走富文本,与 sendFinalAnswer 的语义一致) */
    firstChunkRich: boolean;
    /** 尚未投递的文本(精确原文,含信息源清单等一切尾随内容) */
    remainingText: string;
    /** 已续跑的跳数(仅日志/排障用) */
    hops: number;
    createdAt: number;
}

export async function saveDeliveryContinuation(state: DeliveryContinuationState): Promise<void> {
    await ENV.DATABASE.put(deliveryContinuationKey(state.id), JSON.stringify(state));
}

export async function loadDeliveryContinuation(id: string): Promise<DeliveryContinuationState | null> {
    try {
        const raw = await ENV.DATABASE.get(deliveryContinuationKey(id));
        if (!raw) {
            return null;
        }
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (parsed && parsed.version === 1 && typeof parsed.remainingText === 'string') {
            return parsed as DeliveryContinuationState;
        }
    } catch (e) {
        console.error(`[chat] failed to load delivery continuation ${id}: ${formatError(e)}`);
    }
    return null;
}

export async function deleteDeliveryContinuation(id: string): Promise<void> {
    try {
        await ENV.DATABASE.delete(deliveryContinuationKey(id));
    } catch (e) {
        console.error(`[chat] failed to delete delivery continuation ${id}: ${formatError(e)}`);
    }
}

/** 向更新队列发送一条投递续跑消息;无队列绑定时返回 false(调用方据此知道续跑无从发生) */
export async function enqueueDeliveryContinuation(id: string): Promise<boolean> {
    const queue = ENV.UPDATES_QUEUE;
    if (!queue) {
        return false;
    }
    await queue.send({ kind: 'delivery-continuation', id });
    return true;
}

export interface BudgetedDeliveryResult {
    /** 是否已全部投递完成 */
    done: boolean;
    /** 未投递的剩余文本(done 时为空串) */
    remainingText: string;
    /** 下一段应编辑的消息 id(见 DeliveryContinuationState.editMessageId) */
    editMessageId: number | null;
    /** 下一段是否仍是首段 */
    firstChunkRich: boolean;
}

/**
 * 按 subrequest 预算逐段投递 text:每段发送前先查预算,预算用满(或本次
 * 发送在网络层全程失败,典型是已撞上平台上限)就停下并返回剩余文本,
 * 绝不硬闯——撞限后每次调用都必然失败,重试只是白烧日志。单段的
 * Response 层失败(400/429 等)沿用 MessageSender 既有哲学:发送层内部
 * 已重试过,这里记缺失段并继续后续段,不让一段坏掉整篇、也不让永久
 * 失败的段在续跑里无限循环。
 *
 * onProgress 在每段落账后以最新游标回调:续跑跳靠它把游标实时写回 KV,
 * 使本跳中途抛错被重投时不重复投递;首跳(聊天处理内)可不传,游标只在
 * 停跳时一次性落盘。
 */
export async function deliverTextWithBudget(
    sender: MessageSender,
    text: string,
    options: {
        firstChunkRich?: boolean;
        onProgress?: (progress: BudgetedDeliveryResult) => Promise<void>;
    } = {},
): Promise<BudgetedDeliveryResult> {
    let rest = text;
    let firstChunkRich = options.firstChunkRich ?? true;
    let editMessageId = sender.context.message_id ?? null;
    const snapshot = (): BudgetedDeliveryResult => ({
        done: rest.length === 0,
        remainingText: rest,
        editMessageId,
        firstChunkRich,
    });
    while (rest.length > 0) {
        if (subrequestBudgetReached()) {
            console.error(
                `[chat] subrequest budget reached, deferring remaining delivery (${rest.length} chars) to a continuation hop`,
            );
            return snapshot();
        }
        const chunk = splitMessageText(rest, TELEGRAM_MESSAGE_LIMIT)[0];
        if (!chunk) {
            // 理论上不会发生(rest 非空时 splitter 必出首段);防御性收尾,避免死循环
            rest = '';
            break;
        }
        let resp: Response;
        try {
            resp = firstChunkRich ? await sender.sendRichText(chunk) : await sender.sendPlainText(chunk);
        } catch (e) {
            // send* 内部已把抛错收敛为合成失败响应,这里只是防御:按未投递停跳
            console.error(`[chat] budgeted delivery threw, deferring the rest: ${formatError(e)}`);
            return snapshot();
        }
        if (isNetworkDeliveryFailure(resp)) {
            // 网络层全程无响应(典型是 subrequest 已撞限):本跳再试无意义,停跳续跑
            console.error('[chat] budgeted delivery hit a network-level failure, deferring the rest to a continuation hop');
            return snapshot();
        }
        const delivered = resp.ok || (await isNotModifiedDelivery(resp));
        if (!delivered) {
            // Response 层失败且发送层内部重试已尽:记缺失段、跳过该段继续
            // (与 sendLongMessage 的逐段容错一致),不把永久失败留给续跑死循环
            console.error(`[chat] budgeted delivery chunk failed (status ${resp.status}), skipping this chunk`);
        }
        // 按首段长度精确推进游标:splitMessageText 的首段是 rest 的原文前缀
        rest = rest.slice(chunk.length);
        firstChunkRich = false;
        // 首段之后(无论编辑占位还是新发),后续段一律以新消息发出
        if (editMessageId !== null) {
            sender.update({ message_id: null });
            editMessageId = null;
        }
        await options.onProgress?.(snapshot());
    }
    return snapshot();
}

/**
 * 处理一条投递续跑消息(由 queue consumer 调用):从 KV 读出状态、重建
 * sender、继续投递;仍未投完则回写状态并再发一条续跑消息接力,投完
 * 则清理 KV 记录。状态不存在(已完成被清理/过期)时静默返回——队列
 * 重投与接力消息重复到达都靠这一点保持幂等。
 * 抛错时由 consumer 按队列重试处理:游标在每段后已回写 KV,重投不重复。
 */
export async function resumeDeliveryContinuation(id: string): Promise<void> {
    const state = await loadDeliveryContinuation(id);
    if (!state) {
        return;
    }
    // 用最小字段伪造一条 Message 以复用 MessageContext 的构造语义
    // (chat_id/chat 类型决定群聊回复参数),正文内容不参与投递
    const fakeMessage = {
        message_id: state.replyToMessageId ?? 0,
        date: Math.floor(state.createdAt / 1000),
        chat: { id: state.chatId, type: state.chatType },
        text: '',
    } as Telegram.Message;
    const sender = MessageSender.fromMessage(state.token, fakeMessage);
    if (state.editMessageId !== null) {
        sender.update({ message_id: state.editMessageId });
    }
    const result = await deliverTextWithBudget(sender, state.remainingText, {
        firstChunkRich: state.firstChunkRich,
        onProgress: async progress => {
            await saveDeliveryContinuation({
                ...state,
                remainingText: progress.remainingText,
                editMessageId: progress.editMessageId,
                firstChunkRich: progress.firstChunkRich,
            });
        },
    });
    if (result.done) {
        await deleteDeliveryContinuation(id);
        return;
    }
    if (result.remainingText === state.remainingText) {
        // 本跳毫无进展(首段即网络层失败,如 Telegram API 暂时不可达):
        // 立刻自发续跑消息只会无退避空转,改为抛错走队列自身的重试
        // (带平台退避、max_retries 封顶);游标未动,重投从原地继续
        throw new Error(`delivery continuation ${id} made no progress, scheduling a queue retry`);
    }
    const next: DeliveryContinuationState = {
        ...state,
        remainingText: result.remainingText,
        editMessageId: result.editMessageId,
        firstChunkRich: result.firstChunkRich,
        hops: state.hops + 1,
    };
    await saveDeliveryContinuation(next);
    const enqueued = await enqueueDeliveryContinuation(id);
    console.error(
        `[chat] delivery continuation ${id} deferred again after hop ${next.hops} (${result.remainingText.length} chars left, re-enqueued: ${enqueued})`,
    );
}
