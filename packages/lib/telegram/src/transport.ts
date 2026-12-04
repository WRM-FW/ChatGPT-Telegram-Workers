export type MessageRender = (parseMode: string | null, message: string) => string;

/**
 * 宿主应用注入的传输层配置。telegram 包不读取任何全局环境,
 * 由 core 在每次处理更新前调用 configureTelegram 同步最新值。
 */
export interface TelegramTransportConfig {
    apiDomain?: string;
    defaultParseMode?: string | null;
    renderMessage?: MessageRender | null;
    /** 单个 Telegram API 请求的超时(毫秒);缺省用 TELEGRAM_API_REQUEST_TIMEOUT_MS。主要供测试注入小值 */
    apiRequestTimeoutMs?: number;
}

export const DEFAULT_API_DOMAIN = 'https://api.telegram.org';

let transportConfig: TelegramTransportConfig = {};

export function configureTelegram(config: TelegramTransportConfig): void {
    // 只覆盖显式给出(非 undefined)的字段:宿主每轮例行同步永远给全
    // apiDomain/defaultParseMode/renderMessage 三项,行为与整体替换一致;
    // 未给出的可选注入项(如 apiRequestTimeoutMs)保留既有值,不被例行
    // 同步冲掉
    const next = { ...transportConfig };
    for (const key of Object.keys(config) as (keyof TelegramTransportConfig)[]) {
        const value = config[key];
        if (value !== undefined) {
            (next as Record<string, unknown>)[key] = value;
        }
    }
    transportConfig = next;
}

export function getTelegramConfig(): TelegramTransportConfig {
    return transportConfig;
}

/**
 * 把任意抛出的错误格式化为 `Name: message`,有 cause 时递归附上。
 * 此前发送层各 catch 只把错误对象作为第二个参数打给 console.error,
 * Workers Observability 只留下了堆栈、没有错误名与消息——2026-12-04
 * 14:07 那次 fetch 即时 reject 的具体原因因此无从查起。所有与 Telegram
 * 投递相关的 catch 都应把本函数的输出拼进日志字符串本身。
 */
export function formatError(e: unknown, depth = 0): string {
    if (e instanceof Error) {
        const base = `${e.name}: ${e.message}`;
        const cause = (e as { cause?: unknown }).cause;
        if (cause !== undefined && depth < 3) {
            return `${base} (cause: ${formatError(cause, depth + 1)})`;
        }
        return base;
    }
    return String(e);
}
