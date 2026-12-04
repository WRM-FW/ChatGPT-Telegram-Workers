/**
 * 测试桩:web 包的真实入口(PAGE_HTML)是构建期由 vite 插件生成到 dist 的
 * 模块,源码树里不存在;core 的 vitest 别名原本指向 src/index.ts,任何
 * 导入 app/admin 的测试都会在模块解析阶段失败。测试不关心页面内容,
 * vitest.config.ts 把别名改指向本桩。
 */
export const PAGE_HTML = '<!doctype html><html><body>test page</body></html>';
export default PAGE_HTML;
