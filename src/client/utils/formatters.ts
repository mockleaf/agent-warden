import { AgentProvider, RiskCategory } from '../../shared/types';
import { Locale } from '../../shared/i18n';

/**
 * 格式化大额 Token 数字（如 1,240,000 -> 1.24M）
 */
export function formatTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(2)}M`;
  }
  if (tokens >= 1_000) {
    return `${(tokens / 1_000).toFixed(1)}K`;
  }
  return String(tokens);
}

/**
 * 格式化美元金额
 */
export function formatUsd(amount: number): string {
  if (amount > 0 && amount < 0.01) {
    return `$${amount.toFixed(4)}`;
  }
  return `$${amount.toFixed(2)}`;
}

/**
 * 按本机时区格式化 YYYY-MM-DD 日期（用于导出战报文件名，避免凌晨时段取到前一天 UTC 日期）
 */
export function formatLocalDate(d = new Date()): string {
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${month}-${day}`;
}

/**
 * 格式化相对时间说明
 */
export function formatRelativeTime(iso: string, locale: Locale): string {
  if (!iso) return '-';
  const diffMs = Date.now() - new Date(iso).getTime();
  const mins = Math.max(0, Math.floor(diffMs / 60_000));

  if (mins < 1) return locale === 'zh' ? '刚刚' : 'just now';
  if (mins < 60) return locale === 'zh' ? `${mins} 分钟前` : `${mins}m ago`;

  const hours = Math.floor(mins / 60);
  if (hours < 24) return locale === 'zh' ? `${hours} 小时前` : `${hours}h ago`;

  const days = Math.floor(hours / 24);
  return locale === 'zh' ? `${days} 天前` : `${days}d ago`;
}

/**
 * 返回不同 AI 工具对应的徽章样式与显示名
 */
export function getProviderMeta(provider: AgentProvider | 'simulator'): { label: string; badgeClass: string } {
  switch (provider) {
    case 'codex':
      return {
        label: 'Codex',
        badgeClass: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
      };
    case 'claude':
      return {
        label: 'Claude Code',
        badgeClass: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
      };
    case 'antigravity':
      return {
        label: 'Antigravity',
        badgeClass: 'bg-sky-500/15 text-sky-300 border-sky-500/30',
      };
    default:
      return {
        label: 'Simulator',
        badgeClass: 'bg-purple-500/15 text-purple-300 border-purple-500/30',
      };
  }
}

/**
 * 返回风险类别标签与颜色样式
 */
export function getRiskCategoryMeta(category: RiskCategory, locale: Locale): { label: string; badgeClass: string } {
  if (category === 'loop_retry') {
    return {
      label: locale === 'zh' ? '死循环重试' : 'Runaway Loop',
      badgeClass: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
    };
  }
  if (category === 'secret_access') {
    return {
      label: locale === 'zh' ? '敏感凭证读取' : 'Secret Access',
      badgeClass: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
    };
  }
  return {
    label: locale === 'zh' ? '高危破坏命令' : 'Dangerous Cmd',
    badgeClass: 'bg-red-500/20 text-red-300 border-red-500/40',
  };
}
