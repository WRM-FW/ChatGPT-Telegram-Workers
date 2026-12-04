import type { ClientConfig, CompletionOptions, LLMClient, Message, ToolCall } from '@chatgpt-telegram-workers/ai';
import type { AppSettings, ChatProviderConfig, ImageProviderConfig } from '@chatgpt-telegram-workers/config';
import type { ChatAgent, ImageAgent, StreamHandler } from './types';
import { createClient, createImageClient, findChatProtocol } from '@chatgpt-telegram-workers/ai';
import { ENV } from '@chatgpt-telegram-workers/config';
import { consumeTextStream } from './stream';
import {
    MAX_WEB_SEARCH_CALLS_PER_ROUND,
    parseWebSearchQuery,
    searchTavily,
    WEB_SEARCH_TOOL,
    WEB_SEARCH_TOOL_NAME,
} from './web-search';

/** 联网搜索失败降级时追加到回答末尾的注记 */
export const WEB_SEARCH_FAILED_NOTE = '\n\n（联网搜索失败，本次回答未使用搜索结果）';

/** 超出同一轮搜索上限的调用所回复的 tool 结果(不真正执行搜索) */
export const WEB_SEARCH_LIMIT_NOTE = `Search skipped: at most ${MAX_WEB_SEARCH_CALLS_PER_ROUND} web searches are allowed per turn, so this query was not executed.`;

/** 单个调用搜索失败时回复的 tool 结果(同轮其他调用仍可成功) */
const WEB_SEARCH_CALL_FAILED_RESULT = 'Search failed for this query.';

/**
 * 带 web_search 工具的一轮聊天(仅 chat-completions 且配置了 TAVILY_API_KEY 时走这里):
 * 第 1 次非流式请求带 tools 探测 tool_calls;模型不调工具则回到原流程
 * (流式场景改走原流式请求);调了 web_search 就逐个执行 Tavily 搜索(同一轮
 * 实际搜索封顶 MAX_WEB_SEARCH_CALLS_PER_ROUND 次,超出的调用回上限提示),
 * 把 assistant(tool_calls) + 每调用一条 tool(结果) 追加后发第 2 次请求生成
 * 最终回答(不再带 tools,最多 1 轮)。实际执行的搜索全部失败时降级为普通
 * 回答并在末尾加注记;个别失败只影响该调用的 tool 结果。
 */
export async function chatWithWebSearchTool(
    client: LLMClient,
    options: CompletionOptions,
    onStream: StreamHandler | null,
    settings: AppSettings,
    tavilyApiKey: string,
): Promise<string> {
    const answer = async (opts: CompletionOptions): Promise<string> => {
        if (onStream) {
            return consumeTextStream(client.stream(opts), onStream, settings.telegramMinStreamInterval);
        }
        return (await client.complete(opts)).text;
    };

    const first = await client.complete({ ...options, tools: [WEB_SEARCH_TOOL] });
    const searchCalls = first.toolCalls?.filter(call => call.name === WEB_SEARCH_TOOL_NAME) ?? [];
    if (!searchCalls.length) {
        // 模型没调工具:非流式首轮结果即最终回答;流式场景改走原流式请求
        return onStream ? answer(options) : first.text;
    }

    const toolContents: string[] = [];
    let executed = 0;
    let failed = 0;
    for (const call of searchCalls) {
        if (executed >= MAX_WEB_SEARCH_CALLS_PER_ROUND) {
            toolContents.push(WEB_SEARCH_LIMIT_NOTE);
            continue;
        }
        executed++;
        try {
            const query = parseWebSearchQuery(call);
            if (!query) {
                throw new Error('web_search called without a query');
            }
            toolContents.push(await searchTavily(query, tavilyApiKey, fetch, options.signal));
        } catch {
            failed++;
            toolContents.push(WEB_SEARCH_CALL_FAILED_RESULT);
        }
    }
    if (executed > 0 && failed === executed) {
        return (await answer(options)) + WEB_SEARCH_FAILED_NOTE;
    }
    const toolMessages: Message[] = [
        { role: 'assistant', content: first.text, toolCalls: searchCalls },
        ...searchCalls.map((call, index): Message => ({
            role: 'tool',
            content: toolContents[index],
            toolCallId: call.id,
        })),
    ];
    return answer({ ...options, messages: [...options.messages, ...toolMessages] });
}

/** 强制搜索注入的合成 tool call 的固定 id(无上游调用与之对应) */
export const FORCED_SEARCH_TOOL_CALL_ID = 'call_forced_search';

/**
 * 强制联网搜索一轮聊天(/search 命令走这里,模型没得选):
 * 先执行一次 searchTavily(query),把一组合成的 assistant(tool_calls: web_search{query})
 * + tool(搜索结果) 作为真实工具交换追加到消息末尾,再发一次不带 tools 的请求
 * (流式场景走流式)让模型基于结果写最终回答。注入的是标准 tool 消息,模型按
 * System Prompt 自写文末注记的能力不受影响,故成功注记不在此硬编码。
 * 搜索失败时降级为普通回答 + 末尾 WEB_SEARCH_FAILED_NOTE 注记。
 */
export async function chatWithForcedWebSearch(
    client: LLMClient,
    options: CompletionOptions,
    onStream: StreamHandler | null,
    settings: AppSettings,
    tavilyApiKey: string,
    query: string,
): Promise<string> {
    const answer = async (opts: CompletionOptions): Promise<string> => {
        if (onStream) {
            return consumeTextStream(client.stream(opts), onStream, settings.telegramMinStreamInterval);
        }
        return (await client.complete(opts)).text;
    };

    let result: string;
    try {
        result = await searchTavily(query, tavilyApiKey, fetch, options.signal);
    } catch {
        return (await answer(options)) + WEB_SEARCH_FAILED_NOTE;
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
    return answer({ ...options, messages: [...options.messages, ...toolMessages] });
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
    // 仅 chat-completions 且配置了 TAVILY_API_KEY 时启用 web_search 工具循环与强制搜索;
    // 未配置 Key 时行为与原来完全一致。
    const tavilyApiKey = protocol === 'chat-completions' ? ENV.TAVILY_API_KEY : undefined;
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
        chat: async (messages, onStream) => {
            const { signal, clear } = chatAbortSignal(settings);
            const options = makeOptions(messages, signal);
            try {
                if (tavilyApiKey) {
                    return await chatWithWebSearchTool(client, options, onStream, settings, tavilyApiKey);
                }
                if (onStream) {
                    return await consumeTextStream(
                        client.stream(options),
                        onStream,
                        settings.telegramMinStreamInterval,
                    );
                }
                return (await client.complete(options)).text;
            } finally {
                clear();
            }
        },
        ...(tavilyApiKey
            ? {
                  chatForcedSearch: async (
                      messages: Message[],
                      onStream: StreamHandler | null,
                      query: string,
                  ): Promise<string> => {
                      const { signal, clear } = chatAbortSignal(settings);
                      try {
                          return await chatWithForcedWebSearch(
                              client,
                              makeOptions(messages, signal),
                              onStream,
                              settings,
                              tavilyApiKey,
                              query,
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
