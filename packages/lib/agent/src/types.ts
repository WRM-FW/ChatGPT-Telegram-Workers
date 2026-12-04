import type { Message, Part } from '@chatgpt-telegram-workers/ai';

export type { Message, Part };

/** 流式输出回调,参数为当前累计文本 */
export type StreamHandler = (text: string) => Promise<unknown>;

/** 请求前对历史与当前消息做变换(如 /redo 回退上一条) */
export interface HistoryModifierResult {
    history: Message[];
    message: Message;
}

export type HistoryModifier = (history: Message[], message: Message | null) => HistoryModifierResult;

export interface AgentBase {
    name: string;
    label: string;
    model: string;
    modelList: () => Promise<string[]>;
}

export interface ChatAgent extends AgentBase {
    /** 发送一轮对话,返回助手最终文本;onStream 非空时以增量文本回调 */
    chat: (messages: Message[], onStream: StreamHandler | null) => Promise<string>;
    /**
     * 强制联网搜索一轮对话(可选能力,仅支持工具调用的 agent 提供):
     * 先以 query 执行一次 web_search 并把工具交换注入 messages,再请求模型写最终回答。
     * 未提供该方法的 agent 不支持强制搜索,调用方应自行提示。
     */
    chatForcedSearch?: (messages: Message[], onStream: StreamHandler | null, query: string) => Promise<string>;
}

export interface ImageAgent extends AgentBase {
    /** 生成图片,返回远程 URL 或图片 Blob */
    generate: (prompt: string) => Promise<string | Blob>;
}
