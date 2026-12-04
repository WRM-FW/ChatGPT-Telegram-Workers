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
// 实测同一模型输出的标记内空白位置随机:全角无空格、双竖线带空格
// (< | | DSML | | …)、单竖线带空格、闭合斜杠两侧带空格(< / DSML / …)
// 都出现过,逐个枚举变体的正则必然会漏。因此采用系统性解法:先把含 DSML
// 的尖括号标签整体去掉内部空白(规范化),再用分隔符容忍的严格模式提取
// 与清除。参数正文(query 文本)在标签之外,不受规范化影响。
// 结构化 tool_calls 缺失时从文本里兜底提取;无论提取成功与否,DSML 标记
// 都必须从 text 里清除,绝不外泄给用户。

/** DSML 标记的分隔符:全角/半角竖线与斜杠,规范化后可有可无、个数不限 */
const DSML_SEP = '[｜|/]';
const dsmlCallsBlockRe = new RegExp(
    `<${DSML_SEP}*DSML${DSML_SEP}*calls>([\\s\\S]*?)<${DSML_SEP}*DSML${DSML_SEP}*calls>`,
    'g',
);
const dsmlInvokeRe = new RegExp(
    `<${DSML_SEP}*DSML${DSML_SEP}*invokename=["']([^"']*)["']>([\\s\\S]*?)<${DSML_SEP}*DSML${DSML_SEP}*invoke>`,
    'g',
);
const dsmlParameterRe = new RegExp(
    `<${DSML_SEP}*DSML${DSML_SEP}*parametername=["']([^"']*)["'][^>]*>([\\s\\S]*?)<${DSML_SEP}*DSML${DSML_SEP}*parameter>`,
    'g',
);
/** 规范化后残留 DSML 标记的检测(用于截断损坏/未闭合的标记) */
const dsmlMarkerRe = new RegExp(`<${DSML_SEP}*DSML`);
/** 规范化前(原始文本)的模糊检测:< 之后只隔着空白/竖线/斜杠就出现 DSML */
const dsmlFuzzyMarkerRe = /<\s*\/?[\s｜|/]*DSML/;
/** 流式未完结的疑似 DSML 标记前缀(位于文本末尾、尚未写完 DSML 字样) */
const dsmlPartialMarkerRe = /<\s*\/?[\s｜|/]*(?:D(?:S(?:M(?:L)?)?)?)?$/;

const angleTagRe = /<[^<>]*>/g;

/**
 * 规范化:把内部含 DSML 的尖括号标签整体去掉空白,使随机空白变体收敛为
 * 同一种形态;不含 DSML 的标签与标签外正文(包括参数里的 query 文本)原样保留。
 */
export function normalizeDSMLMarkup(content: string): string {
    return content.replace(angleTagRe, tag => {
        const squashed = tag.replace(/\s+/g, '');
        return squashed.includes('DSML') ? squashed : tag;
    });
}

/**
 * 流式展示的截断点:返回累计文本中第一个完整 DSML 标记的下标;没有完整标记时,
 * 若文本以疑似未写完的 DSML 标记前缀结尾,返回该前缀的下标;都没有返回 -1。
 * 仅用于流式中途编辑的展示抑制,最终文本以 parseDSMLToolCalls 的清理结果为准。
 */
export function dsmlStreamCutIndex(content: string): number {
    const full = content.search(dsmlFuzzyMarkerRe);
    if (full >= 0) {
        return full;
    }
    return content.search(dsmlPartialMarkerRe);
}

/**
 * 从文本中提取 DSML 工具调用并清除全部 DSML 标记(先规范化再严格匹配)。
 * 完整 calls 块整体摘除;损坏/未闭合的 DSML(仍残留标记)从第一个残留标记处
 * 截断——标记之后是机器语法与参数原文,不是给用户看的正文。
 */
export function parseDSMLToolCalls(content: string): { toolCalls: ToolCall[]; text: string } {
    const normalized = normalizeDSMLMarkup(content);
    const toolCalls: ToolCall[] = [];
    for (const block of normalized.matchAll(dsmlCallsBlockRe)) {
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
    let text = normalized.replace(dsmlCallsBlockRe, '');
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
    // 两者都有时以结构化为准,避免重复调用。检测用模糊模式(标记内空白位置随机)。
    if (dsmlFuzzyMarkerRe.test(text)) {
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
    const choice = payload.choices?.at(0);
    const delta = choice?.delta?.content;
    const stopReason =
        typeof choice?.finish_reason === 'string' && choice.finish_reason ? choice.finish_reason : undefined;
    return {
        ...(typeof delta === 'string' ? { delta } : {}),
        ...(stopReason ? { stopReason } : {}),
    };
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
            const { delta, finish, error, stopReason } = parseChatCompletionsSSE(sse);
            if (error) {
                throw new Error(error);
            }
            if (stopReason) {
                options.onStopReason?.(stopReason);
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
