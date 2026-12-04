import type * as Telegram from 'telegram-bot-api-types';
import type { TelegramBotAPI } from '../api';
import { createTelegramBotAPI } from '../api';
import { formatError, getTelegramConfig } from '../transport';

export const DEFAULT_PARSE_MODE = 'Markdown';

/** Telegram 单条消息文本上限 */
export const TELEGRAM_MESSAGE_LIMIT = 4096;

/**
 * 把长文本切成不超过 limit 的片段:优先在窗口尾部的段落/换行边界处切,
 * 避免把 URL、句子拦腰截断;窗口内没有换行时才硬切(并避开 UTF-16
 * 代理对中间,防止切出乱码)。边界太靠前(切出的片段过短)时也回退硬切。
 */
export function splitMessageText(message: string, limit: number = TELEGRAM_MESSAGE_LIMIT): string[] {
    const chunks: string[] = [];
    let rest = message;
    while (rest.length > limit) {
        let cut = limit;
        const windowStart = Math.max(0, limit - 1024);
        const window = rest.slice(windowStart, limit);
        const paraIdx = window.lastIndexOf('\n\n');
        const lineIdx = window.lastIndexOf('\n');
        const boundary = paraIdx >= 0 ? paraIdx : lineIdx;
        if (boundary >= 0 && windowStart + boundary >= Math.floor(limit / 2)) {
            cut = windowStart + boundary;
            chunks.push(rest.slice(0, cut));
            // 切点处的换行不重复出现在下一片段开头
            rest = rest.slice(cut).replace(/^\n+/, '');
            continue;
        }
        // 硬切时避开代理对中间(高代理项在切点前一位时退一格)
        const code = rest.charCodeAt(cut - 1);
        if (code >= 0xd800 && code <= 0xdbff) {
            cut -= 1;
        }
        chunks.push(rest.slice(0, cut));
        rest = rest.slice(cut);
    }
    if (rest.length > 0) {
        chunks.push(rest);
    }
    return chunks;
}

/** 判断一次失败的编辑是否为「内容未变化」(重发相同内容时 Telegram 返回 400,应视为已送达) */
async function isNotModifiedError(resp: Response): Promise<boolean> {
    if (resp.status !== 400) {
        return false;
    }
    try {
        const body = (await resp.clone().json()) as { description?: string };
        return /message is not modified/i.test(body?.description ?? '');
    } catch {
        return false;
    }
}

/** 该响应是否为「内容未变化」的 400(编辑目标已是最新文本,应视为已送达);供预算投递等外部循环判断单段是否落上 */
export async function isNotModifiedDelivery(resp: Response): Promise<boolean> {
    return isNotModifiedError(resp);
}

/** 单个片段失败后的最大重试次数(不含首次发送) */
const CHUNK_MAX_RETRIES = 2;

/**
 * 合成失败响应的标记头:本次投递的每一次尝试都在网络层抛错(fetch
 * reject/超时),从未收到任何 HTTP 响应。与「收到了 Response 但状态
 * 失败」(429/400/500 等 Response 层失败)区分开,供上层做流式编辑
 * 熔断等判断——前者重试无意义,后者按 Telegram 语义处理即可。
 */
export const NETWORK_DELIVERY_ERROR_HEADER = 'X-Telegram-Delivery-Error';

/** 该响应是否为「全程网络层抛错、从未收到 HTTP 响应」的合成失败 */
export function isNetworkDeliveryFailure(resp: Response): boolean {
    return resp.headers.get(NETWORK_DELIVERY_ERROR_HEADER) === 'network';
}

const sleepMs = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/** 从失败响应里取 Telegram 建议的重试等待(毫秒):优先 Retry-After 头,其次响应体 parameters.retry_after,再退回 1 秒 */
async function chunkRetryDelayMs(resp: Response): Promise<number> {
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

class MessageContext implements Record<string, any> {
    chat_id: number;
    message_id: number | null = null; // 当前发生的消息，用于后续编辑
    reply_to_message_id: number | null = null;
    parse_mode: Telegram.ParseMode | null = null;
    allow_sending_without_reply: boolean | null = null;
    disable_web_page_preview: boolean | null = null;

    constructor(chatID: number) {
        this.chat_id = chatID;
    }

    static fromMessage(message: Telegram.Message): MessageContext {
        const ctx = new MessageContext(message.chat.id);
        if (message.chat.type === 'group' || message.chat.type === 'supergroup') {
            ctx.reply_to_message_id = message.message_id;
            ctx.allow_sending_without_reply = true;
        } else {
            ctx.reply_to_message_id = null;
        }
        return ctx;
    }

    static fromCallbackQuery(callbackQuery: Telegram.CallbackQuery): MessageContext {
        const chat = callbackQuery.message?.chat;
        if (!chat) {
            throw new Error('Chat not found');
        }
        const ctx = new MessageContext(chat.id);
        if (chat.type === 'group' || chat.type === 'supergroup') {
            ctx.reply_to_message_id = callbackQuery.message!.message_id;
            ctx.allow_sending_without_reply = true;
        } else {
            ctx.reply_to_message_id = null;
        }
        return ctx;
    }
}

export class MessageSender {
    api: TelegramBotAPI;
    context: MessageContext;

    constructor(token: string, context: MessageContext) {
        this.api = createTelegramBotAPI(token);
        this.context = context;
        this.sendRichText = this.sendRichText.bind(this);
        this.sendPlainText = this.sendPlainText.bind(this);
        this.sendPhoto = this.sendPhoto.bind(this);
    }

    static fromMessage(token: string, message: Telegram.Message): MessageSender {
        return new MessageSender(token, MessageContext.fromMessage(message));
    }

    static fromCallbackQuery(token: string, callbackQuery: Telegram.CallbackQuery): MessageSender {
        return new MessageSender(token, MessageContext.fromCallbackQuery(callbackQuery));
    }

    static fromUpdate(token: string, update: Telegram.Update): MessageSender {
        if (update.callback_query) {
            return MessageSender.fromCallbackQuery(token, update.callback_query);
        }
        if (update.message) {
            return MessageSender.fromMessage(token, update.message);
        }
        throw new Error('Invalid update');
    }

    update(context: MessageContext | Record<string, any>): MessageSender {
        if (!this.context) {
            this.context = context as any;
            return this;
        }
        for (const key in context) {
            (this.context as any)[key] = (context as any)[key];
        }
        return this;
    }

    private async sendMessage(message: string, context: MessageContext): Promise<Response> {
        if (context?.message_id) {
            const params: Telegram.EditMessageTextParams = {
                chat_id: context.chat_id,
                message_id: context.message_id,
                parse_mode: context.parse_mode || undefined,
                text: message,
            };
            if (context.disable_web_page_preview) {
                params.link_preview_options = {
                    is_disabled: true,
                };
            }
            return this.api.editMessageText(params);
        } else {
            const params: Telegram.SendMessageParams = {
                chat_id: context.chat_id,
                parse_mode: context.parse_mode || undefined,
                text: message,
            };
            if (context.reply_to_message_id) {
                params.reply_parameters = {
                    message_id: context.reply_to_message_id,
                    chat_id: context.chat_id,
                    allow_sending_without_reply: context.allow_sending_without_reply || undefined,
                };
            }
            if (context.disable_web_page_preview) {
                params.link_preview_options = {
                    is_disabled: true,
                };
            }
            return this.api.sendMessage(params);
        }
    }

    private renderMessage(parse_mode: Telegram.ParseMode | null, message: string): string {
        const render = getTelegramConfig().renderMessage;
        if (render) {
            return render(parse_mode, message);
        }
        return message;
    }

    private async sendLongMessage(message: string, context: MessageContext): Promise<Response> {
        const chatContext = { ...context };
        const limit = TELEGRAM_MESSAGE_LIMIT;
        if (message.length <= limit) {
            // 原始消息长度小于限制，直接使用当前parse_mode发送
            try {
                const resp = await this.sendMessage(this.renderMessage(context.parse_mode, message), chatContext);
                if (resp.status === 200 || (await isNotModifiedError(resp))) {
                    // 发送成功(或内容未变化、视为已送达)，直接返回
                    return resp;
                }
            } catch (e) {
                // 直发抛错(典型是单请求超时后的 TimeoutError)不许穿透:
                // 落到下方分段路径按逐段重试处理,让超时成为可重试的普通失败
                console.error(
                    `[telegram] direct send threw, falling back to chunked delivery: ${formatError(e)}`,
                );
            }
        }
        // 拆分消息后可能导致markdown格式错乱，所以采用纯文本模式发送,不使用任何parse_mode
        chatContext.parse_mode = null;
        let lastMessageResponse: Response | null = null;
        let firstFailureResponse: Response | null = null;
        const chunks = splitMessageText(message, limit);
        const failedChunks: number[] = [];
        for (let i = 0; i < chunks.length; i++) {
            if (i > 0) {
                chatContext.message_id = null;
            }
            // 逐段容错:单段失败(典型是 429)按 Telegram 建议等待后有限次重试;
            // 发送抛错(网络层)同样计入重试。仍失败也只记录缺失段、继续发
            // 后续段,绝不整篇放弃——旧行为是第一段失败就 break,后面的
            // 内容永远发不出去且无人知晓。
            let chunkResponse: Response | null = null;
            let delivered = false;
            for (let attempt = 0; attempt <= CHUNK_MAX_RETRIES && !delivered; attempt++) {
                if (attempt > 0) {
                    await sleepMs(chunkResponse ? await chunkRetryDelayMs(chunkResponse) : 1000);
                }
                try {
                    chunkResponse = await this.sendMessage(chunks[i], chatContext);
                } catch (e) {
                    console.error(
                        `[telegram] message chunk ${i + 1}/${chunks.length} attempt ${attempt + 1} threw: ${formatError(e)}`,
                    );
                    chunkResponse = null;
                    continue;
                }
                delivered = chunkResponse.status === 200 || (await isNotModifiedError(chunkResponse));
            }
            if (!delivered) {
                failedChunks.push(i);
                if (chunkResponse) {
                    firstFailureResponse ??= chunkResponse;
                    lastMessageResponse = chunkResponse;
                }
                console.error(
                    `[telegram] message chunk ${i + 1}/${chunks.length} failed after ${CHUNK_MAX_RETRIES + 1} attempts, continuing with remaining chunks`,
                );
                continue;
            }
            lastMessageResponse = chunkResponse;
        }
        if (lastMessageResponse === null && !failedChunks.length) {
            throw new Error('Send message failed');
        }
        if (failedChunks.length) {
            console.error(
                `[telegram] long message delivered with missing chunks: ${failedChunks.map(i => i + 1).join(',')} of ${chunks.length}`,
            );
            // 有缺失段时把失败状态交回上层,让调用方知道这次投递不完整
            if (firstFailureResponse) {
                return firstFailureResponse;
            }
            if (lastMessageResponse) {
                return lastMessageResponse;
            }
            // 全部片段都抛错、从未收到任何 HTTP 响应:合成一个带网络层
            // 失败标记的 502,让上层能把它和 Response 层失败区分开
            const resp = new Response('chunk delivery failed', { status: 502 });
            resp.headers.set(NETWORK_DELIVERY_ERROR_HEADER, 'network');
            return resp;
        }
        return lastMessageResponse as Response;
    }

    sendRawMessage(message: Telegram.SendMessageParams): Promise<Response> {
        return this.api.sendMessage(message);
    }

    editRawMessage(message: Telegram.EditMessageTextParams): Promise<Response> {
        return this.api.editMessageText(message);
    }

    sendRichText(
        message: string,
        parseMode: Telegram.ParseMode | null = (getTelegramConfig().defaultParseMode as Telegram.ParseMode) ||
            DEFAULT_PARSE_MODE,
    ): Promise<Response> {
        if (!this.context) {
            throw new Error('Message context not set');
        }
        return this.sendLongMessage(message, {
            ...this.context,
            parse_mode: parseMode,
        });
    }

    sendPlainText(message: string): Promise<Response> {
        if (!this.context) {
            throw new Error('Message context not set');
        }
        return this.sendLongMessage(message, {
            ...this.context,
            parse_mode: null,
        });
    }

    sendPhoto(photo: string | Blob): Promise<Response> {
        if (!this.context) {
            throw new Error('Message context not set');
        }
        const params: Telegram.SendPhotoParams = {
            chat_id: this.context.chat_id,
            photo,
        };
        if (this.context.reply_to_message_id) {
            params.reply_parameters = {
                message_id: this.context.reply_to_message_id,
                chat_id: this.context.chat_id,
                allow_sending_without_reply: this.context.allow_sending_without_reply || undefined,
            };
        }
        return this.api.sendPhoto(params);
    }
}
