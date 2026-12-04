import type { ClientConfig, CompletionOptions, LLMClient, Message, ToolCall } from '@chatgpt-telegram-workers/ai';
import type { AppSettings, ChatProviderConfig, ImageProviderConfig } from '@chatgpt-telegram-workers/config';
import type { ChatAgent, GenerationRoundGuard, ImageAgent, StreamHandler } from './types';
import {
    createClient,
    createImageClient,
    dsmlStreamCutIndex,
    findChatProtocol,
    parseDSMLToolCalls,
} from '@chatgpt-telegram-workers/ai';
import { ENV } from '@chatgpt-telegram-workers/config';
import { consumeTextStream } from './stream';
import {
    isEngineAvailable,
    MAX_WEB_SEARCH_CALLS_PER_ROUND,
    parseWebSearchQuery,
    searchWebWithSources,
    WEB_SEARCH_TOOL,
    WEB_SEARCH_TOOL_NAME,
    type SearchEngine,
    type SearchEnginePreference,
    type WebSearchKeys,
    type WebSearchSource,
} from './web-search';

/** 联网搜索失败降级时追加到回答末尾的注记 */
export const WEB_SEARCH_FAILED_NOTE = '\n\n（联网搜索失败，本次回答未使用搜索结果）';

/** 文末信息源清单的首行注记(由代码确定性追加,不靠模型自写) */
export const WEB_SEARCH_USED_NOTE = '（本回答使用了联网搜索）';

/** 超出同一轮搜索上限的调用所回复的 tool 结果(不真正执行搜索) */
export const WEB_SEARCH_LIMIT_NOTE = `Search skipped: at most ${MAX_WEB_SEARCH_CALLS_PER_ROUND} web searches are allowed per turn, so this query was not executed.`;

/** 单个调用搜索失败时回复的 tool 结果(同轮其他调用仍可成功) */
const WEB_SEARCH_CALL_FAILED_RESULT = 'Search failed for this query.';

/** 指定引擎的强制搜索失败、且另一引擎可用时,在失败注记后给出的改用提示(按失败引擎索引) */
export const FORCED_ENGINE_FAILURE_HINTS: Record<SearchEngine, string> = {
    exa: '\n（可改用 /tavily <问题> 重试）',
    tavily: '\n（可改用 /exa <问题> 重试）',
};

/** 视为「被输出长度上限截断」的停止原因(各协议命名不同:chat-completions=length、anthropic=max_tokens、responses=max_output_tokens) */
const LENGTH_STOP_REASONS = new Set(['length', 'max_tokens', 'max_output_tokens']);

export function isLengthStopReason(reason: string | null | undefined): boolean {
    return reason != null && LENGTH_STOP_REASONS.has(reason);
}

/** 续写一轮后仍被长度截断时追加到回答末尾的注记(被截断绝不静默) */
export const ANSWER_TRUNCATED_NOTE = '\n\n（已达到输出长度上限，回答未能写完；可以回复「继续」让我接着写）';

/** 上游流停滞(无活动超时中止)时追加到回答末尾的注记(被中断绝不静默) */
export const ANSWER_STALLED_NOTE = '\n\n（上游响应中断，回答未能写完；可以回复「继续」让我接着写）';

/** 长度截断后续写轮次的用户指令 */
export const CONTINUATION_INSTRUCTION =
    '请从上文中断的地方继续写下去，不要重复已经写过的内容，不要加开场白，直接续写。';

/**
 * 本轮搜索会话:跨阶段(工具首轮 / DSML 追加轮 / 强制搜索)共享计数与信息源。
 * 计数口径:MAX_WEB_SEARCH_CALLS_PER_ROUND 是「整轮对话实际执行搜索的总次数」
 * 上限(双引擎合并计数,故障转移是同一次调用内部的重试、不另占名额),
 * 所有阶段合并计数(强制搜索本身占 1 次);信息源按注入顺序收集,
 * 收尾时按 URL 去重后附到回答末尾。
 */
interface SearchSession {
    executed: number;
    failed: number;
    sources: WebSearchSource[];
}

function createSearchSession(): SearchSession {
    return { executed: 0, failed: 0, sources: [] };
}

/** 把本轮信息源格式化为文末清单:注记行 + 每条一行「标题：URL」(无标题只写 URL),按 URL 去重保序 */
export function formatSourcesNote(sources: WebSearchSource[]): string {
    const seen = new Set<string>();
    const lines: string[] = [];
    for (const source of sources) {
        if (!source.url || seen.has(source.url)) {
            continue;
        }
        seen.add(source.url);
        lines.push(source.title ? `${source.title}：${source.url}` : source.url);
    }
    if (!lines.length) {
        return '';
    }
    return `${WEB_SEARCH_USED_NOTE}\n${lines.join('\n')}`;
}

/**
 * 收尾:本轮有可用信息源 → 附信息源清单;实际搜索全部失败 → 附失败注记;
 * 其余情况(没搜过/只有上限跳过)原样返回。
 */
function finalizeAnswer(text: string, session: SearchSession): string {
    const note = formatSourcesNote(session.sources);
    if (note) {
        const body = text.trimEnd();
        return body ? `${body}\n\n${note}` : note;
    }
    if (session.executed > 0 && session.failed === session.executed) {
        return text + WEB_SEARCH_FAILED_NOTE;
    }
    return text;
}

/** 逐个执行 web_search 调用并收集信息源;超出整轮上限的调用回上限提示,不真正搜索 */
async function executeSearchCalls(
    session: SearchSession,
    calls: ToolCall[],
    searchKeys: WebSearchKeys,
    signal?: AbortSignal,
    preference: SearchEnginePreference = 'auto',
): Promise<string[]> {
    const contents: string[] = [];
    for (const call of calls) {
        if (session.executed >= MAX_WEB_SEARCH_CALLS_PER_ROUND) {
            contents.push(WEB_SEARCH_LIMIT_NOTE);
            continue;
        }
        session.executed++;
        try {
            const query = parseWebSearchQuery(call);
            if (!query) {
                throw new Error('web_search called without a query');
            }
            const result = await searchWebWithSources(query, searchKeys, { preference, signal });
            session.sources.push(...result.sources);
            contents.push(result.text);
        } catch {
            session.failed++;
            contents.push(WEB_SEARCH_CALL_FAILED_RESULT);
        }
    }
    return contents;
}

/**
 * 流式展示守卫:DSML 标记完整出现(或疑似未写完的前缀位于末尾)时,把推送给
 * Telegram 的累计文本截断在标记之前,避免中途编辑把机器标记闪给用户。
 * 最终消息由上层用清理后的全文整体编辑覆盖,故此处只需抑制展示。
 */
function guardStreamHandler(onStream: StreamHandler): StreamHandler {
    return async text => {
        const cut = dsmlStreamCutIndex(text);
        await onStream(cut >= 0 ? text.slice(0, cut) : text);
    };
}

/**
 * 产出一轮「不带 tools」的回答并处理其中的 DSML:
 * 流式路径此前完全不经过 DSML 处理(SSE 只取 delta 文本),模型在无 tools 的
 * 补全轮次里想追加搜索时只能以 DSML 文本喊出——这里对流式累计全文与非流式
 * 结果统一做「提取调用 + 清除标记」;检出 web_search 调用且允许追加时,真正
 * 执行搜索(计入整轮上限)、注入 tool 结果、再补一轮最终补全。追加只做一轮,
 * 第二轮再检出的调用只清除不再执行,防止循环。
 *
 * 同时处理长度截断:此前 SSE 解析直接丢弃 finish_reason、非流式 stopReason
 * 也无人检查,上游以 length 结束的半截回答会被原样当成完整回答交付。这里
 * 捕获停止原因,被长度截断时自动续写一轮(半截回答作 assistant 消息 + 续写
 * 指令,流式展示拼上前文避免消息内容「重开」);续写后仍被截断则在文末附
 * ANSWER_TRUNCATED_NOTE,绝不静默。
 *
 * 流停滞同样在这里收口:consumeTextStream 的无活动看门狗中止消费后,已累积
 * 文本按「没写完」处理——续写一轮(续写轮同样带看门狗),仍不行则附
 * ANSWER_STALLED_NOTE。追加轮/续写轮抛错时回退到已累积文本,不让异常穿透
 * 到上层跳过 finalizeAnswer。
 */
interface ProducedAnswer {
    text: string;
    stopReason: string | null;
}

async function produceAnswer(
    client: LLMClient,
    options: CompletionOptions,
    onStream: StreamHandler | null,
    settings: AppSettings,
    session: SearchSession,
    searchKeys: WebSearchKeys,
    allowFollowUp = true,
    allowContinuation = true,
    guard?: GenerationRoundGuard,
    preference: SearchEnginePreference = 'auto',
): Promise<ProducedAnswer> {
    let text: string;
    let calls: ToolCall[];
    let stopReason: string | null = null;
    let stalled = false;
    if (onStream) {
        const streamOptions: CompletionOptions = {
            ...options,
            onStopReason: reason => {
                stopReason = reason;
                options.onStopReason?.(reason);
            },
        };
        const raw = await consumeTextStream(
            client.stream(streamOptions),
            guardStreamHandler(onStream),
            settings.telegramMinStreamInterval,
            {
                onInactivityTimeout: () => {
                    stalled = true;
                },
            },
        );
        const parsed = parseDSMLToolCalls(raw);
        text = parsed.text;
        calls = parsed.toolCalls;
    } else {
        const result = await client.complete(options);
        text = result.text;
        calls = result.toolCalls ?? [];
        stopReason = result.stopReason ?? null;
    }
    const searchCalls = calls.filter(call => call.name === WEB_SEARCH_TOOL_NAME);
    if (allowFollowUp && searchCalls.length) {
        // 预算检查点:追加搜索轮要再花数次 fetch(搜索 + 补全),宿主预算
        // 已紧时跳过这一轮,用本轮已生成文本收尾(finalizeAnswer 只会为
        // 已真正执行的搜索附信息源,未执行的调用不留痕)
        if (guard && !guard()) {
            console.error('[agent] generation round skipped: subrequest budget guard declined a follow-up round');
            return { text, stopReason };
        }
        const contents = await executeSearchCalls(session, searchCalls, searchKeys, options.signal, preference);
        const followMessages: Message[] = [
            { role: 'assistant', content: text, toolCalls: searchCalls },
            ...searchCalls.map((call, index): Message => ({
                role: 'tool',
                content: contents[index],
                toolCallId: call.id,
            })),
        ];
        try {
            return await produceAnswer(
                client,
                { ...options, messages: [...options.messages, ...followMessages] },
                onStream,
                settings,
                session,
                searchKeys,
                false,
                allowContinuation,
                guard,
                preference,
            );
        } catch (e) {
            // 追加轮抛错(如非流式 complete 失败)时不连累已生成的内容:
            // 用本轮文本收尾,保证上层 finalizeAnswer 仍会执行、最终消息能落上
            console.error(e);
            return { text, stopReason };
        }
    }
    const lengthCut = isLengthStopReason(stopReason);
    if (lengthCut || stalled) {
        // 被长度截断或流停滞中止:都按「没写完」处理——先续写一轮,续写轮
        // 同样带看门狗;续写失败/仍被切断则附注记,绝不静默交付半截回答
        const cutNote = stalled && !lengthCut ? ANSWER_STALLED_NOTE : ANSWER_TRUNCATED_NOTE;
        // 预算检查点:续写轮同样要再花一次补全 fetch,宿主预算已紧时不再
        // 开轮,直接附注记收尾(与续写后仍被截断的语义一致)
        if (allowContinuation && guard && !guard()) {
            console.error('[agent] generation round skipped: subrequest budget guard declined a continuation round');
            return { text: text + cutNote, stopReason };
        }
        if (allowContinuation) {
            const joinedStream: StreamHandler | null = onStream
                ? async partial => {
                      await onStream(text + partial);
                  }
                : null;
            try {
                const cont = await produceAnswer(
                    client,
                    {
                        ...options,
                        messages: [
                            ...options.messages,
                            { role: 'assistant', content: text },
                            { role: 'user', content: CONTINUATION_INSTRUCTION },
                        ],
                    },
                    joinedStream,
                    settings,
                    session,
                    searchKeys,
                    false,
                    false,
                    guard,
                    preference,
                );
                return { text: text + cont.text.replace(/^\s+/, ''), stopReason: cont.stopReason };
            } catch (e) {
                console.error(e);
                return { text: text + cutNote, stopReason };
            }
        }
        return { text: text + cutNote, stopReason };
    }
    return { text, stopReason };
}

/**
 * 带 web_search 工具的一轮聊天(仅 chat-completions 且至少配置了一个搜索
 * 引擎 Key 时走这里;模型不感知引擎,路由在搜索实现内部完成):
 * 第 1 次非流式请求带 tools 探测 tool_calls;模型不调工具则回到原流程
 * (流式场景改走原流式请求);调了 web_search 就逐个执行搜索(整轮实际
 * 搜索封顶 MAX_WEB_SEARCH_CALLS_PER_ROUND 次,超出的调用回上限提示),把
 * assistant(tool_calls) + 每调用一条 tool(结果)追加后发第 2 次请求生成最终
 * 回答(不再带 tools)。最终回答若以 DSML 文本追加搜索,同样执行一轮追加搜索。
 * 实际执行的搜索全部失败时降级为普通回答并在末尾加注记;本轮用到搜索结果时
 * 由 finalizeAnswer 在文末附信息源清单。
 */
export async function chatWithWebSearchTool(
    client: LLMClient,
    options: CompletionOptions,
    onStream: StreamHandler | null,
    settings: AppSettings,
    searchKeys: WebSearchKeys,
    guard?: GenerationRoundGuard,
): Promise<string> {
    const session = createSearchSession();
    const first = await client.complete({ ...options, tools: [WEB_SEARCH_TOOL] });
    const searchCalls = first.toolCalls?.filter(call => call.name === WEB_SEARCH_TOOL_NAME) ?? [];
    if (!searchCalls.length) {
        // 模型没调工具:非流式首轮结果即最终回答;流式场景改走原流式请求
        // (流式回答仍经 produceAnswer 做 DSML 提取/清除与追加搜索)
        if (onStream) {
            const { text } = await produceAnswer(client, options, onStream, settings, session, searchKeys, true, true, guard);
            return finalizeAnswer(text, session);
        }
        if (isLengthStopReason(first.stopReason)) {
            // 非流式首轮就被长度截断:续写一轮再收尾(续写轮仍被截断时 produceAnswer 内部附注记);
            // 续写抛错时用首轮文本 + 截断注记收尾,保证 finalizeAnswer 执行、最终消息能落上
            try {
                const cont = await produceAnswer(
                    client,
                    {
                        ...options,
                        messages: [
                            ...options.messages,
                            { role: 'assistant', content: first.text },
                            { role: 'user', content: CONTINUATION_INSTRUCTION },
                        ],
                    },
                    null,
                    settings,
                    session,
                    searchKeys,
                    false,
                    false,
                );
                return finalizeAnswer(first.text + cont.text.replace(/^\s+/, ''), session);
            } catch (e) {
                console.error(e);
                return finalizeAnswer(first.text + ANSWER_TRUNCATED_NOTE, session);
            }
        }
        return finalizeAnswer(first.text, session);
    }

    const toolContents = await executeSearchCalls(session, searchCalls, searchKeys, options.signal);
    if (session.executed > 0 && session.failed === session.executed) {
        // 实际执行的搜索全部失败:降级为普通回答(收尾时 finalizeAnswer 附失败注记;
        // 若降级回答里又检出 DSML 调用并搜成功,则改为附信息源清单)
        const { text } = await produceAnswer(client, options, onStream, settings, session, searchKeys, true, true, guard);
        return finalizeAnswer(text, session);
    }
    const toolMessages: Message[] = [
        { role: 'assistant', content: first.text, toolCalls: searchCalls },
        ...searchCalls.map((call, index): Message => ({
            role: 'tool',
            content: toolContents[index],
            toolCallId: call.id,
        })),
    ];
    const { text } = await produceAnswer(
        client,
        { ...options, messages: [...options.messages, ...toolMessages] },
        onStream,
        settings,
        session,
        searchKeys,
        true,
        true,
        guard,
    );
    return finalizeAnswer(text, session);
}

/** 强制搜索注入的合成 tool call 的固定 id(无上游调用与之对应) */
export const FORCED_SEARCH_TOOL_CALL_ID = 'call_forced_search';

/**
 * 强制联网搜索一轮聊天(/search、/exa、/tavily 命令走这里,模型没得选):
 * 先执行一次搜索(计入整轮上限,占 1 次),把一组合成的
 * assistant(tool_calls: web_search{query}) + tool(搜索结果)作为真实工具交换
 * 追加到消息末尾,再发一次不带 tools 的请求(流式场景走流式)让模型基于结果
 * 写最终回答。模型若对已注入结果不满足、在补全里以 DSML 文本追加搜索,
 * produceAnswer 会检出并真正执行(受整轮上限约束)后再补一轮。文末信息源
 * 清单由 finalizeAnswer 确定性追加;强制搜索失败时降级为普通回答 +
 * 末尾 WEB_SEARCH_FAILED_NOTE 注记。
 * preference='auto'(/search)时走双引擎路由 + 故障转移;指定单个引擎
 * (/exa、/tavily)时整轮只用该引擎、不转移,失败注记后若另一引擎可用
 * 再附一句改用提示。
 */
export async function chatWithForcedWebSearch(
    client: LLMClient,
    options: CompletionOptions,
    onStream: StreamHandler | null,
    settings: AppSettings,
    searchKeys: WebSearchKeys,
    query: string,
    guard?: GenerationRoundGuard,
    preference: SearchEnginePreference = 'auto',
): Promise<string> {
    const session = createSearchSession();
    session.executed++;
    let result: string;
    try {
        const searched = await searchWebWithSources(query, searchKeys, { preference, signal: options.signal });
        result = searched.text;
        session.sources.push(...searched.sources);
    } catch {
        session.failed++;
        const { text } = await produceAnswer(
            client,
            options,
            onStream,
            settings,
            session,
            searchKeys,
            true,
            true,
            guard,
            preference,
        );
        const finalized = finalizeAnswer(text, session);
        if (preference !== 'auto' && finalized.includes(WEB_SEARCH_FAILED_NOTE)) {
            const other: SearchEngine = preference === 'exa' ? 'tavily' : 'exa';
            if (isEngineAvailable(other, searchKeys)) {
                return finalized + FORCED_ENGINE_FAILURE_HINTS[preference];
            }
        }
        return finalized;
    }
    const call: ToolCall = {
        id: FORCED_SEARCH_TOOL_CALL_ID,
        name: WEB_SEARCH_TOOL_NAME,
        arguments: JSON.stringify({ query }),
    };
    const toolMessages: Message[] = [
        { role: 'assistant', content: '', toolCalls: [call] },
        { role: 'tool', content: result, toolCallId: call.id },
    ];
    const { text } = await produceAnswer(
        client,
        { ...options, messages: [...options.messages, ...toolMessages] },
        onStream,
        settings,
        session,
        searchKeys,
        true,
        true,
        guard,
        preference,
    );
    return finalizeAnswer(text, session);
}

/** 走 HTTP 客户端的聊天协议(workers 有独立入口) */
export type HttpChatProtocol = 'chat-completions' | 'anthropic-messages' | 'responses';

/**
 * 按 `chatCompleteApiTimeout`(秒,<=0 表示不限)创建超时控制器。
 * 返回 clear,调用方在请求结束后必须清理,避免定时器泄漏。
 */
export function chatAbortSignal(settings: AppSettings): { signal?: AbortSignal; clear: () => void } {
    if (settings.chatCompleteApiTimeout <= 0) {
        return { clear: () => {} };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), settings.chatCompleteApiTimeout * 1000);
    return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

/** 从 provider.options 读取 API Key 的自定义请求头名(Azure 用 `api-key`) */
function apiKeyHeader(provider: ChatProviderConfig): string | undefined {
    const value = provider.options?.apiKeyHeader;
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function clientConfig(provider: ChatProviderConfig, settings: AppSettings): ClientConfig {
    return {
        baseUrl: provider.baseUrl || undefined,
        apiKey: provider.apiKey || undefined,
        apiKeyHeader: apiKeyHeader(provider),
        // 仅对同时支持 URL 与 base64 的协议生效;anthropic 恒内联、workers 恒剥离,由 ai 客户端按协议能力决定
        imageTransfer: settings.telegramImageTransferMode,
    };
}

/** 按协议与实例组装走 HTTP 的聊天 agent(workers 走 workersai.ts) */
export function createChatAgent(
    protocol: HttpChatProtocol,
    provider: ChatProviderConfig,
    settings: AppSettings,
): ChatAgent {
    const client = createClient(protocol, clientConfig(provider, settings));
    // 仅 chat-completions 且至少配置了一个引擎 Key(TAVILY_API_KEY / EXA_API_KEY)
    // 时启用 web_search 工具循环与强制搜索;两个 Key 都未配置时行为与原来完全一致。
    // 双引擎都在时由 searchWebWithSources 内部按查询信号自动路由 + 故障转移。
    const searchKeys: WebSearchKeys =
        protocol === 'chat-completions'
            ? {
                  ...(ENV.TAVILY_API_KEY ? { tavily: ENV.TAVILY_API_KEY } : {}),
                  ...(ENV.EXA_API_KEY ? { exa: ENV.EXA_API_KEY } : {}),
              }
            : {};
    const searchEnabled = !!searchKeys.tavily || !!searchKeys.exa;
    const makeOptions = (messages: Message[], signal?: AbortSignal): CompletionOptions => {
        const extra = provider.extraParams ?? {};
        return {
            model: provider.model,
            system: settings.systemInitMessage || undefined,
            messages,
            signal,
            ...(settings.maxOutputTokens > 0 ? { maxTokens: settings.maxOutputTokens } : {}),
            ...(Object.keys(extra).length ? { extra } : {}),
        };
    };
    return {
        name: provider.id,
        label: provider.label || findChatProtocol(protocol)?.label || protocol,
        model: provider.model || provider.models[0] || '',
        modelList: async () => provider.models,
        chat: async (messages, onStream, guard) => {
            const { signal, clear } = chatAbortSignal(settings);
            const options = makeOptions(messages, signal);
            try {
                if (searchEnabled) {
                    return await chatWithWebSearchTool(client, options, onStream, settings, searchKeys, guard);
                }
                if (onStream) {
                    // 无工具路径不做续写,但长度截断/流停滞至少要标注,不静默交付半截回答
                    let stopReason: string | null = null;
                    let stalled = false;
                    const text = await consumeTextStream(
                        client.stream({
                            ...options,
                            onStopReason: reason => {
                                stopReason = reason;
                            },
                        }),
                        onStream,
                        settings.telegramMinStreamInterval,
                        {
                            onInactivityTimeout: () => {
                                stalled = true;
                            },
                        },
                    );
                    if (stalled) {
                        return text + ANSWER_STALLED_NOTE;
                    }
                    return isLengthStopReason(stopReason) ? text + ANSWER_TRUNCATED_NOTE : text;
                }
                const result = await client.complete(options);
                return isLengthStopReason(result.stopReason) ? result.text + ANSWER_TRUNCATED_NOTE : result.text;
            } finally {
                clear();
            }
        },
        ...(searchEnabled
            ? {
                  chatForcedSearch: async (
                      messages: Message[],
                      onStream: StreamHandler | null,
                      query: string,
                      guard?: GenerationRoundGuard,
                      preference: SearchEnginePreference = 'auto',
                  ): Promise<string> => {
                      const { signal, clear } = chatAbortSignal(settings);
                      try {
                          return await chatWithForcedWebSearch(
                              client,
                              makeOptions(messages, signal),
                              onStream,
                              settings,
                              searchKeys,
                              query,
                              guard,
                              preference,
                          );
                      } finally {
                          clear();
                      }
                  },
              }
            : {}),
    };
}

/** 组装 OpenAI Images 协议的图片 agent(workers 走 workersai.ts) */
export function createImageAgent(provider: ImageProviderConfig): ImageAgent {
    const client = createImageClient('images', {
        model: provider.model,
        baseUrl: provider.baseUrl || undefined,
        apiKey: provider.apiKey || undefined,
        extraParams: provider.extraParams,
    });
    return {
        name: provider.id,
        label: provider.label || 'OpenAI Images',
        model: provider.model || provider.models[0] || '',
        modelList: async () => provider.models,
        generate: prompt => client.generate(prompt),
    };
}
