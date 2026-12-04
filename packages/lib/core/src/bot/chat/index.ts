import type { HistoryModifier, Message, Part, StreamHandler } from '@chatgpt-telegram-workers/agent';
import type * as Telegram from 'telegram-bot-api-types';
import type { WorkerContext } from '../context';
import { loadChatLLM, requestCompletionsFromLLM } from '@chatgpt-telegram-workers/agent';
import { ENV } from '@chatgpt-telegram-workers/config';
import {
    createTelegramBotAPI,
    formatError,
    isNetworkDeliveryFailure,
    MessageSender,
    TELEGRAM_MESSAGE_LIMIT,
} from '@chatgpt-telegram-workers/telegram';

/** 从失败响应里取 Telegram 建议的重试等待(毫秒):优先 Retry-After 头,其次 429 响应体 parameters.retry_after */
async function retryDelayMs(resp: Response): Promise<number> {
    const header = Number.parseInt(resp.headers.get('Retry-After') || '');
    if (Number.isFinite(header) && header >= 0) {
        return Math.min(header * 1000, 10_000);
    }
    try {
        const body = (await resp.clone().json()) as { parameters?: { retry_after?: number } };
        const retryAfter = body?.parameters?.retry_after;
        if (typeof retryAfter === 'number' && retryAfter >= 0) {
            return Math.min(retryAfter * 1000, 10_000);
        }
    } catch {
        // 响应体不可解析时用默认等待
    }
    return 1000;
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/**
 * 最终答案的投递:先按富文本发送;失败(典型是流式编辑过多触发 429)时按
 * Telegram 建议等待后以纯文本重试。仅对单条消息(<=4096)重试——单条编辑
 * 是幂等的,不会像多段发送那样在重试时产生重复片段。
 * 整体仍失败(或投递过程抛错,如单请求超时后的异常穿透)时,再兜底一次
 * 纯文本单发最新全文(超过单条上限则截断到上限内):sender 跟踪的是占位
 * 消息,单发是编辑它、不会与已发出的片段重复刷屏;这是答案到达用户的
 * 最后机会,绝不让一次投递故障把整轮回答丢掉。所有失败都留日志。
 */
async function sendFinalAnswer(sender: MessageSender, answer: string): Promise<Response> {
    let resp: Response | null = null;
    try {
        resp = await sender.sendRichText(answer);
        for (let attempt = 0; attempt < 2 && !resp.ok && answer.length <= TELEGRAM_MESSAGE_LIMIT; attempt++) {
            await sleep(await retryDelayMs(resp));
            resp = await sender.sendPlainText(answer);
        }
    } catch (e) {
        console.error(`[chat] final answer delivery threw, falling back to plain text: ${formatError(e)}`);
    }
    if (!resp || !resp.ok) {
        console.error(
            `[chat] final answer delivery not ok (status ${resp?.status ?? 'threw'}), trying plain-text fallback`,
        );
        try {
            const fallbackText =
                answer.length > TELEGRAM_MESSAGE_LIMIT ? answer.slice(0, TELEGRAM_MESSAGE_LIMIT) : answer;
            resp = await sender.sendPlainText(fallbackText);
        } catch (e) {
            console.error(`[chat] final answer fallback delivery threw: ${formatError(e)}`);
            resp ??= new Response('final delivery failed', { status: 502 });
        }
    }
    if (!resp.ok) {
        // 最终投递失败绝不静默:留日志供 Observability 排查(多段投递的逐段
        // 失败细节由 MessageSender 自己记录,这里记整篇的最终状态)
        console.error(`[chat] final answer delivery failed (status ${resp.status}, length ${answer.length})`);
    }
    return resp;
}

export async function chatWithMessage(
    message: Telegram.Message,
    params: Message | null,
    context: WorkerContext,
    modifier: HistoryModifier | null,
    forcedSearchQuery?: string | null,
): Promise<Response> {
    const sender = MessageSender.fromMessage(context.SHARE_CONTEXT.botToken, message);
    try {
        try {
            const msg = (await sender.sendPlainText('...').then(r => r.json())) as Telegram.ResponseWithMessage;
            sender.update({
                message_id: msg.result.message_id,
            });
        } catch (e) {
            console.error(`[chat] placeholder message send failed: ${formatError(e)}`);
        }
        const api = createTelegramBotAPI(context.SHARE_CONTEXT.botToken);
        setTimeout(
            () =>
                api
                    .sendChatAction({
                        chat_id: message.chat.id,
                        action: 'typing',
                    })
                    .catch(console.error),
            0,
        );
        let onStream: StreamHandler | null = null;
        let nextEnableTime: number | null = null;
        // 流式编辑熔断:某次编辑在网络层失败(fetch reject/超时,含 sender
        // 内部重试后仍全程无 HTTP 响应的合成失败)后,本轮剩余流式编辑
        // 全部跳过。此前不熔断时,编辑每新增 30 字就重跑一整轮「直发+
        // 分段重试」的投递级联、失败被吞、生成端不知情,故障时空转
        // 十几轮直到 webhook 被平台取消(2026-12-04 14:07 实测)。
        // 熔断只停展示层编辑:生成与最终定稿投递不受影响、照常执行。
        // Response 层失败(如 429 节流)不触发熔断,维持既有节流逻辑。
        let streamEditBroken = false;
        if (ENV.CONFIG.settings.streamMode) {
            onStream = async (text: string): Promise<any> => {
                if (streamEditBroken) {
                    return;
                }
                try {
                    // 判断是否需要等待
                    if (nextEnableTime && nextEnableTime > Date.now()) {
                        return;
                    }
                    // 流式展示只编辑占位消息一条:累计文本超过 Telegram 单条上限时
                    // 只展示尾部,绝不触发 MessageSender 的分段发送——分段会新发
                    // 消息并让 sender 的 message_id 漂移到片段消息上,最终全文
                    // 编辑就会落错消息、占位消息残留半截文本。全文由收尾的
                    // sendFinalAnswer 负责完整投递(必要时分段)。
                    const display =
                        text.length > TELEGRAM_MESSAGE_LIMIT ? text.slice(text.length - TELEGRAM_MESSAGE_LIMIT) : text;
                    const resp = await sender.sendPlainText(display);
                    // 网络层全程抛错(从未收到 HTTP 响应):再编辑多少次
                    // 都是同样的失败,熔断本轮剩余流式编辑(只记这一次日志)
                    if (isNetworkDeliveryFailure(resp)) {
                        streamEditBroken = true;
                        console.error(
                            '[chat] stream edit failed at network level, disabling remaining stream edits for this message',
                        );
                        return;
                    }
                    // 判断429:Telegram 的 retry_after 在响应体 parameters 里(头里通常没有)
                    if (resp.status === 429) {
                        const delay = await retryDelayMs(resp);
                        nextEnableTime = Date.now() + delay;
                        return;
                    }
                    nextEnableTime = null;
                    if (resp.ok) {
                        const respJson = (await resp.json()) as Telegram.ResponseWithMessage;
                        sender.update({
                            message_id: respJson.result.message_id,
                        });
                    }
                } catch (e) {
                    // 编辑本身抛错(fetch reject 类):同样熔断,只记这一次
                    streamEditBroken = true;
                    console.error(
                        `[chat] stream edit threw, disabling remaining stream edits for this message: ${formatError(e)}`,
                    );
                }
            };
        }

        const agent = loadChatLLM(ENV.CONFIG);
        if (agent === null) {
            return sender.sendPlainText('LLM is not enable');
        }
        const answer = await requestCompletionsFromLLM(
            params,
            context.SHARE_CONTEXT.chatHistoryKey,
            ENV.CONFIG,
            agent,
            modifier,
            onStream,
            forcedSearchQuery,
        );
        if (nextEnableTime !== null && nextEnableTime > Date.now()) {
            await new Promise(resolve => setTimeout(resolve, (nextEnableTime ?? 0) - Date.now()));
        }
        return sendFinalAnswer(sender, answer);
    } catch (e) {
        console.error(e);
        let errMsg = `Error: ${(e as Error).message}`;
        if (errMsg.length > 2048) {
            // 裁剪错误信息 最长2048
            errMsg = errMsg.substring(0, 2048);
        }
        return sender.sendPlainText(errMsg);
    }
}

export async function extractImageURL(fileId: string | null, context: WorkerContext): Promise<URL | null> {
    if (!fileId) {
        return null;
    }
    const api = createTelegramBotAPI(context.SHARE_CONTEXT.botToken);
    const file = await api.getFileWithReturns({ file_id: fileId });
    const filePath = file.result.file_path;
    if (filePath) {
        const url = URL.parse(
            `${ENV.CONFIG.settings.telegramApiDomain}/file/bot${context.SHARE_CONTEXT.botToken}/${filePath}`,
        );
        if (url) {
            return url;
        }
    }
    return null;
}

export function extractImageFileID(message: Telegram.Message): string | null {
    if (message.photo && message.photo.length > 0) {
        const offset = ENV.CONFIG.settings.telegramPhotoSizeOffset;
        const length = message.photo.length;
        const sizeIndex = Math.max(0, Math.min(offset >= 0 ? offset : length + offset, length - 1));
        return message.photo[sizeIndex]?.file_id;
    } else if (message.document && message.document.thumbnail) {
        return message.document.thumbnail.file_id;
    }
    return null;
}

export async function extractUserMessageItem(message: Telegram.Message, context: WorkerContext): Promise<Message> {
    const settings = ENV.CONFIG.settings;
    let text = message.text || message.caption || '';
    const urls = await extractImageURL(extractImageFileID(message), context).then(u => (u ? [u] : []));
    if (
        settings.extraMessageContext &&
        message.reply_to_message &&
        message.reply_to_message.from &&
        `${message.reply_to_message.from.id}` !== `${context.SHARE_CONTEXT.botId}` // ignore bot reply
    ) {
        const extraText = message.reply_to_message.text || message.reply_to_message.caption || '';
        if (extraText) {
            text = `${text}\nThe following is the referenced context: ${extraText}`;
        }
        if (settings.extraMessageMediaCompatible.includes('image') && message.reply_to_message.photo) {
            const url = await extractImageURL(extractImageFileID(message.reply_to_message), context);
            if (url) {
                urls.push(url);
            }
        }
    }
    const params: Message = {
        role: 'user',
        content: text,
    };
    if (urls.length > 0) {
        const contents = new Array<Part>();
        if (text) {
            contents.push({ type: 'text', text });
        }
        for (const url of urls) {
            contents.push({ type: 'image', image: url });
        }
        params.content = contents;
    }
    return params;
}
