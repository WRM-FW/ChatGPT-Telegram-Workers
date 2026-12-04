import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    beginSubrequestBudget,
    countSubrequest,
    createTelegramBotAPI,
    DELIVERY_SUBREQUEST_BUDGET,
    endSubrequestBudget,
    GENERATION_SUBREQUEST_RESERVE,
    isSubrequestBudgetActive,
    PLATFORM_SUBREQUEST_LIMIT,
    subrequestBudgetReached,
    subrequestsUsed,
} from '@chatgpt-telegram-workers/telegram';

// 子请求预算计数器:口径(只计 Telegram Bot API 调用)、默认值与
// begin/end 语义。计数器是模块级状态,每个用例结束必须 end 复位。
describe('subrequest budget counter', () => {
    afterEach(() => {
        endSubrequestBudget();
        vi.unstubAllGlobals();
    });

    it('is inactive by default: counting is a no-op and the budget never reads as reached', () => {
        expect(isSubrequestBudgetActive()).toBe(false);
        countSubrequest();
        countSubrequest();
        expect(subrequestsUsed()).toBe(0);
        expect(subrequestBudgetReached()).toBe(false);
    });

    it('defaults leave a fixed generation reserve under the platform limit', () => {
        // 免费版单 invocation 外部 subrequest 上限 50;投递预算 = 上限 - 生成预留
        expect(PLATFORM_SUBREQUEST_LIMIT).toBe(50);
        expect(DELIVERY_SUBREQUEST_BUDGET).toBe(PLATFORM_SUBREQUEST_LIMIT - GENERATION_SUBREQUEST_RESERVE);
        expect(DELIVERY_SUBREQUEST_BUDGET).toBeLessThan(PLATFORM_SUBREQUEST_LIMIT);
    });

    it('counts manual increments and reports reached exactly at the limit', () => {
        beginSubrequestBudget(3);
        expect(isSubrequestBudgetActive()).toBe(true);
        countSubrequest();
        countSubrequest();
        expect(subrequestsUsed()).toBe(2);
        expect(subrequestBudgetReached()).toBe(false);
        countSubrequest();
        expect(subrequestBudgetReached()).toBe(true);
    });

    it('re-beginning resets the counter (each queue hop starts fresh)', () => {
        beginSubrequestBudget(2);
        countSubrequest();
        countSubrequest();
        expect(subrequestBudgetReached()).toBe(true);
        beginSubrequestBudget(2);
        expect(subrequestsUsed()).toBe(0);
        expect(subrequestBudgetReached()).toBe(false);
    });

    it('counts each Bot API call exactly once through the client request funnel', async () => {
        const fetchMock = vi.fn(async () =>
            new Response(JSON.stringify({ ok: true, result: { message_id: 1, date: 0, chat: { id: 1, type: 'private' } } }), {
                status: 200,
                headers: { 'content-type': 'application/json' },
            })
        );
        vi.stubGlobal('fetch', fetchMock);
        const api = createTelegramBotAPI('123:ABC');
        beginSubrequestBudget(10);
        // sendMessageWithReturns 走 requestJSON -> request:只应计 1 次,不得双计
        await api.sendMessageWithReturns({ chat_id: 1, text: 'hi' });
        expect(subrequestsUsed()).toBe(1);
        await api.sendMessageWithReturns({ chat_id: 1, text: 'hi again' });
        expect(subrequestsUsed()).toBe(2);
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });
});
