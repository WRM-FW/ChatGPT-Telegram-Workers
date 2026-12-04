import type { AppConfig, AppSettings } from './types';

export const DEFAULT_SETTINGS: AppSettings = {
    language: 'zh-cn',
    updateBranch: 'master',
    publicBaseUrl: '',
    telegramApiDomain: 'https://api.telegram.org',
    defaultParseMode: 'Markdown',
    systemInitMessage: null,
    streamMode: true,
    // 整轮总超时(秒)安全网:此前默认 0(不限),非流式请求/搜索请求一旦在上游
    // 悬挂就和流停滞一样让 webhook 无限等、最终消息永不落上。默认 300 秒
    // 远大于正常一轮耗时(实测 P90 约 35 秒),只在真悬挂时触发;需要不限时
    // 可在管理页显式改回 0。注意:已保存到 KV 的旧配置若已把该项写成 0,
    // 改默认值不生效,需在管理页把该项调大。
    chatCompleteApiTimeout: 300,
    // 默认给足输出上限:0 表示不向上游传 max_tokens、吃上游默认(聚合供应商
    // 常见默认仅 2048/4096 token,长回答会被 finish_reason=length 静默截断)
    maxOutputTokens: 8192,
    telegramMinStreamInterval: 0,
    telegramPhotoSizeOffset: 1,
    telegramImageTransferMode: 'base64',
    modelListColumns: 1,

    allowAllUsers: false,
    allowedUserIds: [],
    allowedGroupIds: [],
    groupChatBotEnable: true,
    groupChatBotShareMode: true,

    autoTrimHistory: true,
    maxHistoryLength: 20,
    maxTokenLength: -1,
    historyImagePlaceholder: null,

    showReplyButton: false,
    extraMessageContext: false,
    extraMessageMediaCompatible: ['image'],
    hideCommandButtons: [],
    safeMode: true,
    debugMode: false,
    devMode: false,
};

/** 默认没有配置任何 AI 提供商,全部由管理页添加 */
export const DEFAULT_CONFIG: AppConfig = {
    version: 1,
    defaultChatProvider: null,
    defaultImageProvider: null,
    settings: { ...DEFAULT_SETTINGS },
    chatProviders: [],
    imageProviders: [],
    plugins: [],
    customCommands: [],
};

/** 默认配置的独立副本:避免调用方原地修改污染模块级常量 */
export function cloneDefaultConfig(): AppConfig {
    return structuredClone(DEFAULT_CONFIG);
}
