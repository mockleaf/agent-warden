import path from 'node:path';
import type { SessionSummary } from '../shared/types.js';

// 显式列出可导出的字段，避免将会话标题、路径、原始 ID 和风险详情带入报表。
const columns = [
  'provider', 'project', 'model', 'startedAt', 'updatedAt', 'inputTokens', 'cachedInputTokens',
  'outputTokens', 'totalTokens', 'estimatedCostUsd', 'cacheSavedUsd', 'usageTruncated',
] as const;

function csvCell(value: string | number | boolean): string {
  if (typeof value !== 'string') return String(value);
  // 即使被双引号包裹，电子表格也可能将来自日志的字符串当作公式执行。
  const text = /^\s*[=+@-]|^[\t\r\n]/.test(value) ? "'" + value : value;
  return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}

export function exportSessionUsage(
  sessions: readonly SessionSummary[],
  format: 'csv' | 'json',
  plainProjects = false
): string {
  const projects = new Map<string, string>();
  const rows = sessions.map((s) => {
    const key = s.projectPath || s.projectName;
    if (!projects.has(key)) projects.set(key, `Workspace #${projects.size + 1}`);
    return {
      provider: s.provider,
      // 仪表盘的 projectName 可能包含上级目录，导出明文时只保留末级名称。
      project: plainProjects ? path.win32.basename(s.projectName) : projects.get(key)!,
      model: s.model,
      startedAt: s.startedAt,
      updatedAt: s.updatedAt,
      inputTokens: s.inputTokens,
      cachedInputTokens: s.cachedInputTokens,
      outputTokens: s.outputTokens,
      totalTokens: s.totalTokens,
      estimatedCostUsd: s.estimatedCostUsd,
      cacheSavedUsd: s.cacheSavedUsd,
      usageTruncated: Boolean(s.usageTruncated),
    };
  });
  if (format === 'json') return JSON.stringify(rows, null, 2) + '\n';
  const lines = rows.map((row) => columns.map((column) => csvCell(row[column])).join(','));
  return [columns.join(','), ...lines].join('\r\n') + '\r\n';
}
