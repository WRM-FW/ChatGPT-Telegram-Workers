import * as path from 'node:path';
import { createVitestConfig } from '../../../vitest.config.shared.js';

const config = createVitestConfig({
    root: import.meta.dirname,
    hashAlias: true,
    workspaceDeps: ['ai', 'agent', 'config', 'telegram', 'plugins', 'i18n', 'web'],
});

// web 包的 src/index.ts 是构建期生成物(PAGE_HTML),仓库内不存在,共享
// 别名指向它会让任何导入 app/admin 的测试直接解析失败。测试不关心页面
// 内容,把 web 的别名改指向本地桩模块(见 src/test-web-stub.ts)。
const alias = (config as { resolve?: { alias?: { find: unknown; replacement: string }[] } }).resolve?.alias ?? [];
for (const entry of alias) {
    if (entry.find === '@chatgpt-telegram-workers/web') {
        entry.replacement = path.resolve(import.meta.dirname, 'src/test-web-stub.ts');
    }
}

export default config;
