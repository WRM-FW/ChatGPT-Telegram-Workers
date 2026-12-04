import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ENV } from '@chatgpt-telegram-workers/config';
import { loadI18n } from '@chatgpt-telegram-workers/i18n';
import { commandsBindScope, commandsDocument } from './index';
import { MENU_COMMANDS } from './menu-commands';

// 测试夹具文案:仅用于验证注册管线(白名单 + scopes -> setMyCommands 数据),
// 不是生产文案。生产描述来自 i18n 的 command.help.search(四种语言均已补齐,
// 见下方真实文案用例)。
const SEARCH_DESC_FIXTURE = 'Search description (test fixture)';
const SEARCH_SCOPES = ['all_private_chats', 'all_group_chats', 'all_chat_administrators'];

let originalSearchDesc: string | undefined;

beforeEach(() => {
    originalSearchDesc = ENV.I18N.command.help['search'];
    // 保证注册数据只受被测因素影响:默认配置无隐藏命令、无自定义命令/插件
    ENV.CONFIG.settings.hideCommandButtons = [];
    ENV.CONFIG.customCommands = [];
    ENV.CONFIG.plugins = [];
});

afterEach(() => {
    if (originalSearchDesc === undefined) {
        delete ENV.I18N.command.help['search'];
    } else {
        ENV.I18N.command.help['search'] = originalSearchDesc;
    }
});

describe('MENU_COMMANDS whitelist', () => {
    it('includes /search and keeps the previous commands in order', () => {
        expect(MENU_COMMANDS.slice(0, 6)).toEqual(['/new', '/redo', '/img', '/admin', '/models', '/help']);
        expect(MENU_COMMANDS).toContain('/search');
    });
});

describe('commandsBindScope / commandsDocument with /search (fixture description)', () => {
    beforeEach(() => {
        ENV.I18N.command.help['search'] = SEARCH_DESC_FIXTURE;
    });

    it('registers /search in all three scopes declared by SearchCommandHandler', () => {
        const bound = commandsBindScope();
        for (const scope of SEARCH_SCOPES) {
            expect(bound[scope].scope).toEqual({ type: scope });
            const entry = bound[scope].commands.find(c => c.command === '/search');
            expect(entry).toEqual({ command: '/search', description: SEARCH_DESC_FIXTURE });
        }
    });

    it('includes /search in the /help document', () => {
        const doc = commandsDocument();
        expect(doc).toContainEqual({ command: '/search', description: SEARCH_DESC_FIXTURE });
    });

    // 机制测试:注册管线要求描述非空,夹具模拟缺失时命令不得被注册
    it('still requires an i18n help description: without command.help.search the command is not registered', () => {
        delete ENV.I18N.command.help['search'];
        const bound = commandsBindScope();
        for (const scope of SEARCH_SCOPES) {
            expect(bound[scope].commands.some(c => c.command === '/search')).toBe(false);
        }
        expect(commandsDocument().some(item => item.command === '/search')).toBe(false);
    });
});

describe('commandsBindScope / commandsDocument with /search (real i18n descriptions)', () => {
    it.each(['en', 'zh-hans', 'zh-hant', 'pt'])('language %s ships a non-empty command.help.search', (lang) => {
        const desc = loadI18n(lang).command.help['search'];
        expect(typeof desc).toBe('string');
        expect(desc.length).toBeGreaterThan(0);
    });

    it('registers /search with the real description of the active language in all three scopes', () => {
        const realDesc = ENV.I18N.command.help['search'];
        expect(typeof realDesc).toBe('string');
        expect(realDesc.length).toBeGreaterThan(0);
        const bound = commandsBindScope();
        for (const scope of SEARCH_SCOPES) {
            const entry = bound[scope].commands.find(c => c.command === '/search');
            expect(entry).toEqual({ command: '/search', description: realDesc });
        }
    });

    it('includes /search with the real description in the /help document', () => {
        const realDesc = ENV.I18N.command.help['search'];
        expect(commandsDocument()).toContainEqual({ command: '/search', description: realDesc });
    });
});

describe('MENU_COMMANDS whitelist for /exa and /tavily', () => {
    it('includes /exa and /tavily after /search', () => {
        expect(MENU_COMMANDS).toContain('/exa');
        expect(MENU_COMMANDS).toContain('/tavily');
        expect(MENU_COMMANDS.indexOf('/exa')).toBeGreaterThan(MENU_COMMANDS.indexOf('/search'));
        expect(MENU_COMMANDS.indexOf('/tavily')).toBeGreaterThan(MENU_COMMANDS.indexOf('/exa'));
    });

    it.each(['en', 'zh-hans', 'zh-hant', 'pt'])('language %s ships non-empty command.help.exa and command.help.tavily', (lang) => {
        const help = loadI18n(lang).command.help;
        expect(typeof help['exa']).toBe('string');
        expect(help['exa'].length).toBeGreaterThan(0);
        expect(typeof help['tavily']).toBe('string');
        expect(help['tavily'].length).toBeGreaterThan(0);
    });

    it('registers /exa and /tavily with the real descriptions in all three scopes', () => {
        const bound = commandsBindScope();
        for (const scope of SEARCH_SCOPES) {
            for (const cmd of ['/exa', '/tavily']) {
                const entry = bound[scope].commands.find(c => c.command === cmd);
                expect(entry).toEqual({ command: cmd, description: ENV.I18N.command.help[cmd.substring(1)] });
            }
        }
        const doc = commandsDocument();
        expect(doc).toContainEqual({ command: '/exa', description: ENV.I18N.command.help['exa'] });
        expect(doc).toContainEqual({ command: '/tavily', description: ENV.I18N.command.help['tavily'] });
    });
});
