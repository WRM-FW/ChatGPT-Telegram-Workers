import type { ClientConfig, CompletionOptions, LLMClient, Message } from '@chatgpt-telegram-workers/ai';
import type { AppSettings, ChatProviderConfig, ImageProviderConfig } from '@chatgpt-telegram-workers/config';
import type { ChatAgent, ImageAgent, StreamHandler } from './types';
import { createClient, createImageClient, findChatProtocol } from '@chatgpt-telegram-workers/ai';
import { ENV } from '@chatgpt-telegram-workers/config';
import { consumeTextStream } from './stream';
import { parseWebSearchQuery, searchTavily, WEB_SEARCH_TOOL, WEB_SEARCH_TOOL_NAME } from './web-search';

/** 联网搜索失败降级时追加到回答末尾的注记 */
export const WEB_SEARCH_FAILED_NOTE = '\n\n（联网搜索失败，本次回答未使用搜索结果）';

/**
 * 带 web_search 工具的一轮聊天(仅 chat-completions 且配置了 TAVILY_API_KEY 时走这里):
 * 第 1 次非流式请求带 tools 探测 tool_calls;模型不调工具则回到原流程
 * (流式场景改走原流式请求);调了 web_search 就执行 Tavily 搜索,把
 * assistant(tool_calls) + tool(结果) 追加后发第 2 次请求生成最终回答
 * (不再带 tools,最多 1 轮)。搜索失败降级为普通回答并在末尾加注记。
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
    const searchCall = first.toolCalls?.find(call => call.name === WEB_SEARCH_TOOL_NAME);
    if (!searchCall) {
        // 模型没调工具:非流式首轮结果即最终回答;流式场景改走原流式请求
        return onStream ? answer(options) : first.text;
    }

    let toolMessages: Message[];
    try {
        const query = parseWebSearchQuery(searchCall);
        if (!query) {
            throw new Error('web_search called without a query');
        }
        const result = await searchTavily(query, tavilyApiKey, fetch, options.signal);
        toolMessages = [
            { role: 'assistant', content: first.text, toolCalls: [searchCall] },
            { role: 'tool', content: result, toolCallId: searchCall.id },
        ];
    } catch {
        return (await answer(options)) + WEB_SEARCH_FAILED_NOTE;
    }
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
    return {
        name: provider.id,
        label: provider.label || findChatProtocol(protocol)?.label || protocol,
        model: provider.model || provider.models[0] || '',
        modelList: async () => provider.models,
        chat: async (messages, onStream) => {
            const extra = provider.extraParams ?? {};
            const { signal, clear } = chatAbortSignal(settings);
            const options: CompletionOptions = {
                model: provider.model,
                system: settings.systemInitMessage || undefined,
                messages,
                signal,
                ...(settings.maxOutputTokens > 0 ? { maxTokens: settings.maxOutputTokens } : {}),
                ...(Object.keys(extra).length ? { extra } : {}),
            };
            try {
                // 仅 chat-completions 且配置了 TAVILY_API_KEY 时启用 web_search 工具循环;
                // 未配置 Key 时行为与原来完全一致。
                if (protocol === 'chat-completions' && ENV.TAVILY_API_KEY) {
                    return await chatWithWebSearchTool(client, options, onStream, settings, ENV.TAVILY_API_KEY);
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
