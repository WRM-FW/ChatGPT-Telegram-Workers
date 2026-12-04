import type * as Telegram from 'telegram-bot-api-types';
import type { MessageHandler, UpdateHandler } from './types';
import { formatError } from './transport';

export interface Update2MessageOptions<Context = unknown> {
    /**
     * 全部消息中间件无抛错地处理完成后调用(某个中间件返回 Response
     * 提前结束、或全部返回 null 走完,都算完成);任一中间件抛错时
     * 不调用。供「成功后才落标记」类逻辑挂载(如旧消息去重标记)——
     * 处理被中断/失败时不落标记,同一消息的重发才会被放行重新处理。
     * 钩子自身的错误只记日志,不影响已经完成的处理结果。
     */
    onMessageHandled?: (message: Telegram.Message, context: Context) => Promise<void> | void;
}

/**
 * 通用中间件:从 Update 中取出 Message,依次交给消息中间件处理
 */
export class Update2MessageHandler<Context = unknown> implements UpdateHandler<Context> {
    messageHandlers: MessageHandler<Context>[];
    private readonly options?: Update2MessageOptions<Context>;

    constructor(messageHandlers: MessageHandler<Context>[], options?: Update2MessageOptions<Context>) {
        this.messageHandlers = messageHandlers;
        this.options = options;
    }

    loadMessage(body: Telegram.Update): Telegram.Message {
        if (body.edited_message) {
            throw new Error('Ignore edited message');
        }
        if (body.message) {
            return body.message;
        }
        throw new Error('Invalid message');
    }

    handle = async (update: Telegram.Update, context: Context): Promise<Response | null> => {
        const message = this.loadMessage(update);
        let result: Response | null = null;
        for (const handler of this.messageHandlers) {
            result = await handler.handle(message, context);
            if (result) {
                break;
            }
        }
        // 走到这里说明没有任何中间件抛错:处理已完成,才触发完成钩子
        if (this.options?.onMessageHandled) {
            try {
                await this.options.onMessageHandled(message, context);
            } catch (e) {
                console.error(`[telegram] onMessageHandled hook failed: ${formatError(e)}`);
            }
        }
        return result;
    };
}
