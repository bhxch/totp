// packages/core/src/sync/versioned/historyWindow.ts
// 版本化同步历史窗口默认值与 provider 能力差异化配置。

/** 默认历史窗口：从当前 ref 头起保留最近 64 代可达修订（spec §7.2 步骤 8）。 */
export const DEFAULT_HISTORY_WINDOW = 64

/** GitHub Gist 单 gist 硬限制：文件数 300（超出顶层 truncated 截断列表）、单文件内容超 1MB 时
 *  GitHub 返回 truncated 不可读。版本化同步的修订/refs 各占一个 gist 文件，故把 Gist 主源的历史
 *  窗口收窄到 24：稳态修订文件约 25 个 + 每设备一个 ref，远低于 300 上限，避免文件列表被截断
 *  导致后续 list 报错、GC 永远无法运行清理。（单文件 1MB 上限仍要求库体积适中，超限时 get 抛明确错误。） */
export const GIST_HISTORY_WINDOW = 24

/** 按 provider 能力返回版本化历史窗口：Gist 收窄为 24，其余（webdav/s3/gdrive/onedrive 等）默认 64。 */
export function versionedHistoryWindowFor(providerId: string): number {
  return providerId === 'gist' ? GIST_HISTORY_WINDOW : DEFAULT_HISTORY_WINDOW
}
