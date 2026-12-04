import { describe, expect, it, vi } from 'vitest';
import { consumeTextStream } from './stream';

const noopStream = async () => {};

describe('consumeTextStream inactivity watchdog', () => {
    it('returns the accumulated text and reports the stall when the stream hangs', async () => {
        async function* hanging(): AsyncGenerator<string> {
            yield '已生成的内容'.repeat(10);
            // 上游连接还开着但再也不吐字(聚合供应商/代理层悬挂)
            await new Promise(() => {});
            yield '永远不到达';
        }
        const onInactivityTimeout = vi.fn();
        const started = Date.now();
        const text = await consumeTextStream(hanging(), noopStream, 0, {
            inactivityTimeoutMs: 50,
            onInactivityTimeout,
        });
        expect(text).toBe('已生成的内容'.repeat(10));
        expect(onInactivityTimeout).toHaveBeenCalledTimes(1);
        // 看门狗在超时量级内返回,而不是无限等下去
        expect(Date.now() - started).toBeLessThan(5000);
    });

    it('does not fire the watchdog for a stream that completes normally', async () => {
        async function* normal(): AsyncGenerator<string> {
            yield '第一段内容'.repeat(10);
            yield '第二段内容'.repeat(10);
        }
        const onInactivityTimeout = vi.fn();
        const text = await consumeTextStream(normal(), noopStream, 0, {
            inactivityTimeoutMs: 50,
            onInactivityTimeout,
        });
        expect(text).toBe(`${'第一段内容'.repeat(10)}${'第二段内容'.repeat(10)}`);
        expect(onInactivityTimeout).not.toHaveBeenCalled();
    });

    it('keeps the previous error semantics for a stream that throws mid-way', async () => {
        async function* broken(): AsyncGenerator<string> {
            yield '出错前的内容'.repeat(10);
            throw new Error('upstream boom');
        }
        const onInactivityTimeout = vi.fn();
        const text = await consumeTextStream(broken(), noopStream, 0, {
            inactivityTimeoutMs: 50,
            onInactivityTimeout,
        });
        expect(text).toContain('出错前的内容');
        expect(text).toContain('Error: upstream boom');
        expect(onInactivityTimeout).not.toHaveBeenCalled();
    });

    it('treats AbortError as a silent partial return (total-timeout path)', async () => {
        async function* aborted(): AsyncGenerator<string> {
            yield '中断前的内容'.repeat(10);
            const error = new Error('The operation was aborted');
            error.name = 'AbortError';
            throw error;
        }
        const text = await consumeTextStream(aborted(), noopStream, 0, { inactivityTimeoutMs: 50 });
        expect(text).toBe('中断前的内容'.repeat(10));
    });
});

describe('consumeTextStream update step throttling', () => {
    it('emits display updates roughly every STREAM_UPDATE_STEP chars, not per small chunk', async () => {
        // 4000 字分 100 次小块到达:旧步长(30 字)会推送 130+ 次编辑,
        // 新步长下只应在每约 300 字处推送一次(约 13 次)
        async function* long(): AsyncGenerator<string> {
            for (let i = 0; i < 100; i++) {
                yield 'x'.repeat(40);
            }
        }
        const emitted: string[] = [];
        const text = await consumeTextStream(
            long(),
            async payload => {
                emitted.push(payload);
            },
            0,
            { inactivityTimeoutMs: 50 },
        );
        expect(text).toBe('x'.repeat(4000));
        expect(emitted.length).toBeGreaterThanOrEqual(12);
        expect(emitted.length).toBeLessThanOrEqual(14);
        // 每次推送的都是当时累计全文 + 省略号后缀;40 字一块时触发点落在
        // 320 的倍数处,末次推送是 3840 字处,尾部 160 字未及步长不再推送
        expect(emitted.at(-1)).toBe(`${'x'.repeat(3840)}\n...`);
        for (const payload of emitted) {
            expect(payload.endsWith('\n...')).toBe(true);
        }
    });
});

describe('consumeTextStream onStream callback watchdog', () => {
    it('skips a display update whose callback hangs and still delivers the full text', async () => {
        // 每段 350 字:越过 300 字的编辑步长,三段各触发一次展示推送
        async function* normal(): AsyncGenerator<string> {
            yield '第一段内容'.repeat(70);
            yield '第二段内容'.repeat(70);
            yield '第三段内容'.repeat(70);
        }
        // 回调永远不 settle(Telegram 编辑请求挂死时的等价形态)
        const onStream = vi.fn((_text: string) => new Promise<void>(() => {}));
        const onInactivityTimeout = vi.fn();
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const started = Date.now();
        try {
            const text = await consumeTextStream(normal(), onStream, 0, {
                inactivityTimeoutMs: 50,
                onInactivityTimeout,
            });
            // 全文完整返回:展示层挂死没有中止生成,也没有按流停滞误报
            expect(text).toBe(`${'第一段内容'.repeat(70)}${'第二段内容'.repeat(70)}${'第三段内容'.repeat(70)}`);
            expect(onInactivityTimeout).not.toHaveBeenCalled();
            // 每次展示都被尝试过(挂死的是回调,不是消费循环)
            expect(onStream.mock.calls.length).toBeGreaterThanOrEqual(2);
            expect(errorSpy.mock.calls.flat().join(' ')).toContain('onStream callback did not settle');
            // 总耗时在「每轮一个截止」的量级内,而不是无限等下去
            expect(Date.now() - started).toBeLessThan(5000);
        } finally {
            errorSpy.mockRestore();
        }
    });

    it('recovers within the same round when only the first callback hangs', async () => {
        // 每段 350 字:越过 300 字的编辑步长,两段各触发一次展示推送
        async function* normal(): AsyncGenerator<string> {
            yield '第一段内容'.repeat(70);
            yield '第二段内容'.repeat(70);
        }
        const delivered: string[] = [];
        let calls = 0;
        const onStream = vi.fn((text: string) => {
            calls++;
            if (calls === 1) {
                return new Promise<void>(() => {});
            }
            delivered.push(text);
            return Promise.resolve();
        });
        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            const text = await consumeTextStream(normal(), onStream, 0, { inactivityTimeoutMs: 50 });
            expect(text).toBe(`${'第一段内容'.repeat(70)}${'第二段内容'.repeat(70)}`);
            // 第一次编辑被跳过后,后续编辑照常送达,展示没有整轮报废
            expect(delivered.length).toBeGreaterThanOrEqual(1);
            expect(delivered.at(-1)).toContain('第二段内容');
        } finally {
            errorSpy.mockRestore();
        }
    });
});
