import type { SSEMessage } from './sse';
import type {
    ClientConfig,
    CompletionOptions,
    CompletionResult,
    LLMClient,
    Message,
    Part,
    Protocol,
    SSEParseResult,
    ToolCall,
    Usage,
} from './types';
import { contentToText, sumTokens } from './common';
import { joinUrl, parseJSONSync, postJSON } from './fetch';
import { adaptMessageImages, DEFAULT_IMAGE_MIME_TYPE, resolveImage, toDataURI } from './image';
import { imageAdaptMode } from './protocols';
import { iterSSEMessages, isDoneSentinel } from './sse';

const DEFAULT_BASE_URL = 'https://api.openai.com/v1';

function toUsage(usage: any): Usage | undefined {
    if (!usage) {
        return undefined;
    }
    const inputTokens = usage.prompt_tokens;
    const outputTokens = usage.completion_tokens;
    return {
        inputTokens,
        outputTokens,
        totalTokens: usage.total_tokens ?? sumTokens(inputTokens, outputTokens),
    };
}

function renderPart(part: Part): any | null {
    if (part.type === 'text') {
        return { type: 'text', text: part.text };
    }
    const image = resolveImage(part.image, part.mimeType || DEFAULT_IMAGE_MIME_TYPE);
    if (image.base64) {
        return {
            type: 'image_url',
            image_url: { url: toDataURI(image.base64, image.mimeType || DEFAULT_IMAGE_MIME_TYPE) },
        };
    }
    if (image.url) {
        return { type: 'image_url', image_url: { url: image.url } };
    }
    return null;
}

function renderMessage(message: Message): any {
    const rendered: any =
        typeof message.content === 'string'
            ? { role: message.role, content: message.content }
            : {
                  role: message.role,
                  content: message.content.map(renderPart).filter(part => part !== null),
              };
    if (message.toolCalls?.length) {
        rendered.tool_calls = message.toolCalls.map(call => ({
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: call.arguments },
        }));
    }
    if (message.role === 'tool' && message.toolCallId) {
        rendered.tool_call_id = message.toolCallId;
    }
    return rendered;
}

export function buildChatCompletionsBody(options: CompletionOptions, stream: boolean): any {
    const messages = [...options.messages];
    if (options.system) {
        messages.unshift({ role: 'system', content: options.system });
    }
    return {
        ...options.extra,
        model: options.model,
        ...(stream ? { stream: true } : {}),
        ...(options.maxTokens !== undefined ? { max_tokens: options.maxTokens } : {}),
        ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
        ...(options.topP !== undefined ? { top_p: options.topP } : {}),
        ...(options.stop ? { stop: options.stop } : {}),
        ...(options.tools?.length
            ? {
                  tools: options.tools.map(tool => ({
                      type: 'function',
                      function: {
                          name: tool.name,
                          ...(tool.description ? { description: tool.description } : {}),
                          parameters: tool.parameters,
                      },
                  })),
              }
            : {}),
        messages: messages.map(renderMessage),
    };
}

/**
 * 工具名归一化:部分模型把 web_search 写成 websearch / Web_Search 等形态,
 * 大小写与下划线差异统一映射回 web_search;其余名字原样保留(由上层按需忽略)。
 */
export function normalizeToolName(name: string): string {
    const trimmed = name.trim();
    return trimmed.toLowerCase().replace(/_/g, '') === 'websearch' ? 'web_search' : trimmed;
}

// ---- DeepSeek DSML 兜底解析 ----
// 部分 DeepSeek 系模型(经聚合供应商)不走结构化 tool_calls,而是把原生 DSML
// 工具调用标记当普通文本 content 输出,例如:
//   <｜DSML｜calls><｜DSML｜invoke name="websearch">
//     <｜DSML｜parameter name="query" string="true">…</｜DSML｜parameter>
//   </｜DSML｜invoke></｜DSML｜calls>
// 结构化 tool_calls 缺失时从文本里兜底提取;无论提取成功与否,DSML 标记
// 都必须从 text 里清除,绝不外泄给用户。

/** DSML 标记里的竖线可能是全角 ｜ 或半角 | */
const DSML_PIPE = '[｜|]';
const dsmlCallsBlockRe = new RegExp(
    `<${DSML_PIPE}DSML${DSML_PIPE}calls>([\\s\\S]*?)<\\/${DSML_PIPE}DSML${DSML_PIPE}calls>`,
    'g',
);
const dsmlInvokeRe = new RegExp(
    `<${DSML_PIPE}DSML${DSML_PIPE}invoke\\s+name=["']([^"']*)["']>([\\s\\S]*?)<\\/${DSML_PIPE}DSML${DSML_PIPE}invoke>`,
    'g',
);
const dsmlParameterRe = new RegExp(
    `<${DSML_PIPE}DSML${DSML_PIPE}parameter\\s+name=["']([^"']*)["'][^>]*>([\\s\\S]*?)<\\/${DSML_PIPE}DSML${DSML_PIPE}parameter>`,
    'g',
);
const dsmlMarkerRe = new RegExp(`<\\/?${DSML_PIPE}DSML${DSML_PIPE}`);

/**
 * 从文本中提取 DSML 工具调用并清除全部 DSML 标记。
 * 完整 calls 块整体摘除;损坏/未闭合的 DSML(仍残留标记)从第一个残留标记处
 * 截断——标记之后是机器语法与参数原文,不是给用户看的正文。
 */
export function parseDSMLToolCalls(content: string): { toolCalls: ToolCall[]; text: string } {
    const toolCalls: ToolCall[] = [];
    for (const block of content.matchAll(dsmlCallsBlockRe)) {
        for (const invoke of block[1].matchAll(dsmlInvokeRe)) {
            const name = normalizeToolName(invoke[1]);
            if (!name) {
                continue;
            }
            const args: Record<string, string> = {};
            for (const param of invoke[2].matchAll(dsmlParameterRe)) {
                args[param[1]] = param[2].trim();
            }
            toolCalls.push({ id: `call_dsml_${toolCalls.length}`, name, arguments: JSON.stringify(args) });
        }
    }
    let text = content.replace(dsmlCallsBlockRe, '');
    const markerIndex = text.search(dsmlMarkerRe);
    if (markerIndex >= 0) {
        text = text.slice(0, markerIndex);
    }
    return { toolCalls, text: text.trim() };
}

export function parseChatCompletionsResponse(data: any): CompletionResult {
    if (data?.error) {
        throw new Error(data.error.message || 'Unknown error');
    }
    const choice = data?.choices?.at(0);
    if (!choice) {
        throw new Error('Empty response from provider');
    }
    const rawToolCalls = choice.message?.tool_calls;
    let toolCalls: ToolCall[] = Array.isArray(rawToolCalls)
        ? rawToolCalls
              .filter((call: any) => call?.function?.name)
              .map((call: any, index: number) => ({
                  id: typeof call.id === 'string' && call.id ? call.id : `call_${index}`,
                  name: normalizeToolName(call.function.name),
                  arguments: typeof call.function.arguments === 'string' ? call.function.arguments : '',
              }))
        : [];
    let text = contentToText(choice.message?.content);
    // DSML 兜底:文本含 DSML 标记时一律清除;结构化 tool_calls 缺失时才从 DSML 提取,
    // 两者都有时以结构化为准,避免重复调用。
    if (dsmlMarkerRe.test(text)) {
        const dsml = parseDSMLToolCalls(text);
        text = dsml.text;
        if (!toolCalls.length) {
            toolCalls = dsml.toolCalls;
        }
    }
    return {
        text,
        usage: toUsage(data?.usage),
        stopReason: choice?.finish_reason ?? null,
        ...(toolCalls.length ? { toolCalls } : {}),
    };
}

export function parseChatCompletionsSSE(sse: SSEMessage): SSEParseResult {
    if (isDoneSentinel(sse.data)) {
        return { finish: true };
    }
    const payload = parseJSONSync(sse.data);
    if (!payload) {
        return {};
    }
    if (payload.error) {
        return { error: payload.error.message || 'Unknown error' };
    }
    const delta = payload.choices?.at(0)?.delta?.content;
    return typeof delta === 'string' ? { delta } : {};
}

export class ChatCompletionsClient implements LLMClient {
    readonly protocol: Protocol = 'chat-completions';
    private readonly config: ClientConfig;

    constructor(config: ClientConfig = {}) {
        this.config = config;
    }

    private endpoint(): string {
        return joinUrl(this.config.baseUrl || DEFAULT_BASE_URL, '/chat/completions');
    }

    private headers(options: CompletionOptions, stream: boolean): Record<string, string> {
        const keyHeader = this.config.apiKeyHeader || 'authorization';
        const apiKeyValue = this.config.apiKeyHeader ? this.config.apiKey : `Bearer ${this.config.apiKey}`;
        return {
            'content-type': 'application/json',
            ...(stream ? { accept: 'text/event-stream' } : {}),
            ...(this.config.apiKey ? { [keyHeader]: apiKeyValue } : {}),
            ...this.config.headers,
            ...options.headers,
        };
    }

    private async request(options: CompletionOptions, stream: boolean): Promise<Response> {
        const mode = imageAdaptMode(this.protocol, this.config.imageTransfer);
        const adapted = { ...options, messages: await adaptMessageImages(options.messages, mode, this.config.fetch) };
        return postJSON(this.endpoint(), {
            headers: this.headers(options, stream),
            body: buildChatCompletionsBody(adapted, stream),
            signal: options.signal,
            fetch: this.config.fetch,
        });
    }

    async complete(options: CompletionOptions): Promise<CompletionResult> {
        const response = await this.request(options, false);
        return parseChatCompletionsResponse(await response.json());
    }

    async *stream(options: CompletionOptions): AsyncIterable<string> {
        const response = await this.request(options, true);
        for await (const sse of iterSSEMessages(response)) {
            const { delta, finish, error } = parseChatCompletionsSSE(sse);
            if (error) {
                throw new Error(error);
            }
            if (finish) {
                return;
            }
            if (delta) {
                yield delta;
            }
        }
    }
}
