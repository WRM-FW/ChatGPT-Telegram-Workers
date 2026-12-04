import type {
    HistoryModifier,
    Message,
    Part,
    SearchEnginePreference,
    StreamHandler,
} from '@chatgpt-telegram-workers/agent';
import type * as Telegram from 'telegram-bot-api-types';
import type { WorkerContext } from '../context';
import { loadChatLLM, requestCompletionsFromLLM } from '@chatgpt-telegram-workers/agent';
import { ENV } from '@chatgpt-telegram-workers/config';
import {
    createTelegramBotAPI,
    formatError,
    isNetworkDeliveryFailure,
    isSubrequestBudgetActive,
    MessageSender,
    splitMessageText,
    subrequestBudgetReached,
    TELEGRAM_MESSAGE_LIMIT,
} from '@chatgpt-telegram-workers/telegram';
import {
    deliverTextWithBudget,
    enqueueDeliveryContinuation,
    newDeliveryContinuationId,
    saveDeliveryContinuation,
} from './delivery-continuation';

export * from './delivery-continuation';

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
 * 渐进定稿阈值:流式期间距上次定稿新增字符达到这个量就把已累积文本
 * 定稿成一条永久消息。背景:webhook 改先回 200 后,处理在 waitUntil
 * 后台执行,但实测(2026-12-04 14:48–14:56)平台对 waitUntil 任务有
 * 约 30 秒的存活上限——生成+投递超过 30 秒的长回答仍会被中途取消,
 * 整篇答案随之丢失。渐进定稿把「被杀」的损失从整篇缩小到最后一个
 * 未定稿片段:已定稿片段是独立的永久消息,不随 invocation 被取消而消失。
 */
export const STREAM_COMMIT_CHARS = 1200;

/** 渐进定稿的时间阈值:距上次定稿超过这个时长且有新增内容时也定稿(与字数阈值先到为准) */
export const STREAM_COMMIT_INTERVAL_MS = 12_000;

/** 定稿发送失败后的重试间隔:失败片段不丢(留给定稿投递兜底),但不在每次流式回调里重跑投递级联 */
const STREAM_COMMIT_FAILURE_BACKOFF_MS = 15_000;

/** 流式 payload 末尾的省略号后缀(consumeTextStream 追加;DSML 守卫截断时可能没有) */
const STREAM_PAYLOAD_SUFFIX = '\n...';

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
    forcedSearchPreference: SearchEnginePreference = 'auto',
): Promise<Response> {
    const sender = MessageSender.fromMessage(context.SHARE_CONTEXT.botToken, message);
    // 当前流式编辑目标(占位消息)的 id;渐进定稿后会换成新占位消息的 id,
    // 新占位创建失败时为 null(此时不再做流式编辑,尾部留给定稿投递新发)
    let placeholderId: number | null = null;
    try {
        try {
            const msg = (await sender.sendPlainText('...').then(r => r.json())) as Telegram.ResponseWithMessage;
            placeholderId = msg.result.message_id;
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
        // 渐进定稿状态:committedText 是已作为永久消息落上的答案前缀
        // (定稿片段此后不再参与编辑与最终投递);流在新一轮重开(如 DSML
        // 追加搜索的第二轮生成)导致累计文本与已定稿前缀分叉时,置
        // commitDisabled 停用后续定稿,最终投递以前缀校验决定发尾部还是全文。
        let committedText = '';
        let committedLength = 0;
        let lastCommitAt = Date.now();
        let commitDisabled = false;
        let commitRetryAfter = 0;

        /**
         * 把 raw 中尚未定稿的头部定稿为一条永久消息:把当前占位消息直接
         * 编辑成片段全文(纯文本路径,走 MessageSender 既有的逐段重试),
         * 它就此成为独立的永久消息、保持在对话中的原位顺序;随后新发一条
         * 「...」占位消息作为剩余文本的编辑目标。失败时不动 committedLength
         * (内容留给后续定稿重试或最终投递),并退避一段时间,避免每次流式
         * 回调都重跑一遍投递级联。
         */
        const tryCommitSegment = async (raw: string): Promise<void> => {
            // subrequest 预算已满:定稿也是一次 Telegram 调用,硬闯必然失败,
            // 留着未定稿文本给最终投递的预算路径转续跑,不在这里烧重试
            if (subrequestBudgetReached()) {
                return;
            }
            const uncommitted = raw.slice(committedLength);
            if (!uncommitted) {
                return;
            }
            // 片段长度封顶在定稿阈值:展示回调的节律(流式步长)比阈值粗时,
            // 一次回调可能带来远超阈值的新文本,若整段定稿,片段长度就随
            // 回调节律漂移;封顶后每段恒为阈值量(在边界处切分),剩余文本
            // 留给后续回调继续定稿或最终投递。阈值(1200)远小于单条上限
            // (4096),splitMessageText 的首段即原文精确前缀,账目按原文对齐。
            const segment =
                uncommitted.length > STREAM_COMMIT_CHARS
                    ? splitMessageText(uncommitted, STREAM_COMMIT_CHARS)[0]
                    : uncommitted;
            if (!segment) {
                return;
            }
            let resp: Response;
            try {
                resp = await sender.sendPlainText(segment);
            } catch (e) {
                commitRetryAfter = Date.now() + STREAM_COMMIT_FAILURE_BACKOFF_MS;
                console.error(`[chat] progressive commit threw, keeping text for later delivery: ${formatError(e)}`);
                return;
            }
            if (!resp.ok) {
                commitRetryAfter = Date.now() + STREAM_COMMIT_FAILURE_BACKOFF_MS;
                console.error(
                    `[chat] progressive commit failed (status ${resp.status}), keeping text for later delivery`,
                );
                if (isNetworkDeliveryFailure(resp)) {
                    // 网络层全程无响应:后续流式编辑同样无望,按熔断语义停发
                    streamEditBroken = true;
                    console.error(
                        '[chat] stream edit failed at network level, disabling remaining stream edits for this message',
                    );
                }
                return;
            }
            committedText += segment;
            committedLength += segment.length;
            lastCommitAt = Date.now();
            // 为剩余文本开新的占位消息;创建失败则本轮不再有编辑目标,
            // 尾部改由最终投递以新消息发送(sender 的 message_id 保持 null)
            sender.update({ message_id: null });
            placeholderId = null;
            try {
                const placeholderResp = await sender.sendPlainText('...');
                if (placeholderResp.ok) {
                    const placeholderJson = (await placeholderResp.json()) as Telegram.ResponseWithMessage;
                    placeholderId = placeholderJson.result.message_id;
                    sender.update({ message_id: placeholderId });
                } else {
                    console.error(
                        `[chat] placeholder after commit failed (status ${placeholderResp.status}), tail will be delivered as a new message`,
                    );
                }
            } catch (e) {
                console.error(
                    `[chat] placeholder after commit threw, tail will be delivered as a new message: ${formatError(e)}`,
                );
            }
        };

        if (ENV.CONFIG.settings.streamMode) {
            onStream = async (text: string): Promise<any> => {
                // payload 是累计全文 + 「\n...」后缀(DSML 守卫截断在标记处时无后缀)
                const raw = text.endsWith(STREAM_PAYLOAD_SUFFIX)
                    ? text.slice(0, text.length - STREAM_PAYLOAD_SUFFIX.length)
                    : text;
                // 与已定稿前缀对齐的偏移;分叉(流重开)时按未定稿展示并停用定稿
                let offset = 0;
                if (committedLength > 0) {
                    if (raw.startsWith(committedText)) {
                        offset = committedLength;
                    } else if (!commitDisabled) {
                        commitDisabled = true;
                        console.error(
                            '[chat] streamed text diverged from committed segments, disabling progressive commit for this message',
                        );
                    }
                }
                // subrequest 预算用满:后续编辑/定稿必然被平台拒绝,按熔断
                // 语义停发(只记一次),生成照常继续,剩余投递由最终阶段转续跑
                if (!streamEditBroken && subrequestBudgetReached()) {
                    streamEditBroken = true;
                    console.error(
                        '[chat] subrequest budget reached, disabling remaining stream edits for this message; delivery will continue in a continuation hop',
                    );
                }
                if (streamEditBroken) {
                    return;
                }
                try {
                    // 判断是否需要等待
                    if (nextEnableTime && nextEnableTime > Date.now()) {
                        return;
                    }
                    // 渐进定稿:达到字数/时间阈值先把已累积文本定稿落上,
                    // 再编辑新占位展示剩余尾部
                    if (
                        !commitDisabled &&
                        placeholderId != null &&
                        offset === committedLength &&
                        Date.now() >= commitRetryAfter
                    ) {
                        const uncommittedLength = raw.length - committedLength;
                        const commitDue =
                            uncommittedLength >= STREAM_COMMIT_CHARS ||
                            (uncommittedLength > 0 && Date.now() - lastCommitAt >= STREAM_COMMIT_INTERVAL_MS);
                        if (commitDue) {
                            await tryCommitSegment(raw);
                            if (raw.startsWith(committedText)) {
                                offset = committedLength;
                            }
                        }
                    }
                    if (streamEditBroken) {
                        return;
                    }
                    // 已定稿但新占位创建失败:没有编辑目标,尾部留给定稿投递
                    if (placeholderId == null && committedLength > 0) {
                        return;
                    }
                    const tailRaw = raw.slice(offset);
                    if (tailRaw.length === 0) {
                        // 当前片段尚无新内容,占位消息保持「...」
                        return;
                    }
                    // 流式展示只编辑当前占位消息一条:尾部超过 Telegram 单条上限时
                    // 只展示末尾,绝不触发 MessageSender 的分段发送——分段会新发
                    // 消息并让 sender 的 message_id 漂移到片段消息上。未定稿尾部
                    // 由收尾的 sendFinalAnswer 负责完整投递(必要时分段)。
                    let display = offset === 0 ? text : `${tailRaw}${STREAM_PAYLOAD_SUFFIX}`;
                    if (display.length > TELEGRAM_MESSAGE_LIMIT) {
                        display = display.slice(display.length - TELEGRAM_MESSAGE_LIMIT);
                    }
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
                        placeholderId = respJson.result.message_id;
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
            // 生成轮次检查点:预算已满时 agent 不再开启追加搜索/续写轮,
            // 用已生成文本收尾——新轮次的 fetch 只会挤占投递额度,甚至让
            // 整轮撞限后连已生成内容都投不出去。预算未启用时恒放行。
            () => !subrequestBudgetReached(),
            forcedSearchPreference,
        );
        if (nextEnableTime !== null && nextEnableTime > Date.now()) {
            await new Promise(resolve => setTimeout(resolve, (nextEnableTime ?? 0) - Date.now()));
        }
        // 渐进定稿已落上的前缀不再重复投递:最终投递只发未定稿的尾部。
        // 信息源清单由 agent 层确定性地拼在 answer 末尾,天然落在尾部里
        // 一起发出;尾部为空即说明答案已全部定稿、且没有清单等尾随内容
        // 待发(有清单时 answer 必然长于已定稿正文,尾部不会为空)。
        let tail = answer;
        if (committedLength > 0) {
            if (answer.startsWith(committedText)) {
                tail = answer.slice(committedLength);
            } else if (answer.startsWith(committedText.trimEnd())) {
                // 定稿时片段尾部的空白可能被收尾处理(如信息源拼接前的
                // trimEnd)吃掉:按去尾空白后的前缀对齐,空白随尾部补发无碍
                tail = answer.slice(committedText.trimEnd().length);
            } else {
                console.error(
                    '[chat] final answer does not start with the committed segments, delivering the full answer',
                );
            }
        }
        if (tail.trim().length === 0) {
            // 答案已全部定稿落上,只剩当前占位消息的「...」残影:删掉它收尾
            if (placeholderId != null) {
                try {
                    await sender.api.deleteMessage({ chat_id: message.chat.id, message_id: placeholderId });
                } catch (e) {
                    console.error(`[chat] failed to delete the leftover placeholder message: ${formatError(e)}`);
                }
            }
            return new Response('ok', { status: 200 });
        }
        if (isSubrequestBudgetActive()) {
            // 队列 consumer 跳内:最终投递也受 subrequest 预算守门。预算内
            // 投完即结束;未投完则把剩余全文与游标存 KV、发续跑消息接力,
            // 本跳到此正常收尾(消息本身已处理完成,去重标记照常落——
            // 续跑只负责投递,不需要、也不会重新生成答案)。
            const outcome = await deliverTextWithBudget(sender, tail, { firstChunkRich: true });
            if (outcome.done) {
                return new Response('ok', { status: 200 });
            }
            const id = newDeliveryContinuationId();
            await saveDeliveryContinuation({
                version: 1,
                id,
                token: context.SHARE_CONTEXT.botToken,
                chatId: message.chat.id,
                chatType: message.chat.type,
                replyToMessageId: sender.context.reply_to_message_id ?? null,
                editMessageId: outcome.editMessageId,
                firstChunkRich: outcome.firstChunkRich,
                remainingText: outcome.remainingText,
                hops: 0,
                createdAt: Date.now(),
            });
            const enqueued = await enqueueDeliveryContinuation(id);
            console.error(
                `[chat] final delivery deferred to continuation ${id} (${outcome.remainingText.length} chars remaining, enqueued: ${enqueued})`,
            );
            return new Response('ok', { status: 200 });
        }
        return sendFinalAnswer(sender, tail);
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
