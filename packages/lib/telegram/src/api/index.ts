import type * as Telegram from 'telegram-bot-api-types';
import { countSubrequest } from '../budget';
import { DEFAULT_API_DOMAIN, getTelegramConfig } from '../transport';

/**
 * 单个 Telegram API 请求的超时(毫秒)。此前所有 Telegram fetch 没有任何
 * signal:api.telegram.org 或中间代理把连接挂住(不响应也不断开)时,请求
 * 永久悬挂——流式编辑的一次 editMessageText 停滞就能把整轮对话冻死,
 * LLM 侧的超时与流看门狗都管不到这一层。20 秒量级:正常 Telegram 请求
 * 亚秒级完成,20 秒足够吸收网络抖动与代理排队,又远小于整轮 300 秒总
 * 超时,超时后按普通请求失败抛出,由发送层的既有重试逻辑接住。
 */
export const TELEGRAM_API_REQUEST_TIMEOUT_MS = 20_000;

function requestSignal(): AbortSignal {
    const timeoutMs = getTelegramConfig().apiRequestTimeoutMs ?? TELEGRAM_API_REQUEST_TIMEOUT_MS;
    return AbortSignal.timeout(timeoutMs);
}

class APIClientBase {
    readonly token: string;
    readonly baseURL: string;

    constructor(token: string, baseURL?: string) {
        this.token = token;
        const domain = baseURL || getTelegramConfig().apiDomain || DEFAULT_API_DOMAIN;
        this.baseURL = domain.replace(/\/+$/, '');
        this.request = this.request.bind(this);
        this.requestJSON = this.requestJSON.bind(this);
    }

    private uri(method: Telegram.BotMethod): string {
        return `${this.baseURL}/bot${this.token}/${method}`;
    }

    private jsonRequest<T>(method: Telegram.BotMethod, params: T): Promise<Response> {
        return fetch(this.uri(method), {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(params),
            signal: requestSignal(),
        });
    }

    private formDataRequest<T>(method: Telegram.BotMethod, params: T): Promise<Response> {
        const formData = new FormData();
        for (const key in params) {
            const value = params[key];
            if (value instanceof File) {
                formData.append(key, value, value.name);
            } else if (value instanceof Blob) {
                formData.append(key, value, 'blob');
            } else if (typeof value === 'string') {
                formData.append(key, value);
            } else {
                formData.append(key, JSON.stringify(value));
            }
        }
        return fetch(this.uri(method), {
            method: 'POST',
            body: formData,
            signal: requestSignal(),
        });
    }

    request<T>(method: Telegram.BotMethod, params: T): Promise<Response> {
        // 全部 Bot API 调用收敛于此:在此记一次外部 subrequest(计数口径
        // 与预算语义见 budget.ts)。requestJSON 经 request 转发,不会重复计。
        countSubrequest();
        for (const key in params) {
            if (params[key] instanceof File || params[key] instanceof Blob) {
                return this.formDataRequest(method, params);
            }
        }
        return this.jsonRequest(method, params);
    }

    async requestJSON<T, R>(method: Telegram.BotMethod, params: T): Promise<R> {
        return this.request(method, params).then(res => res.json() as R);
    }
}

export type TelegramBotAPI = APIClientBase & Telegram.AllBotMethods;

export function createTelegramBotAPI(token: string, baseURL?: string): TelegramBotAPI {
    const client = new APIClientBase(token, baseURL);
    return new Proxy(client, {
        get(target, prop, receiver) {
            if (prop in target) {
                return Reflect.get(target, prop, receiver);
            }
            return (...args: any[]) => {
                if (typeof prop === 'string' && prop.endsWith('WithReturns')) {
                    const method = prop.slice(0, -11) as Telegram.BotMethod;
                    return Reflect.apply(target.requestJSON, target, [method, ...args]);
                }
                return Reflect.apply(target.request, target, [prop as Telegram.BotMethod, ...args]);
            };
        },
    }) as TelegramBotAPI;
}
