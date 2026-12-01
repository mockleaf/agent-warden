import { BadgeTone, getAgentCatalogItem, isAgentProvider } from '../../shared/agentCatalog';
import { AgentProvider, RiskCategory } from '../../shared/types';
import { Locale } from '../../shared/i18n';

const TONE_BADGE_CLASS: Record<BadgeTone, string> = {
  emerald: 'bg-emerald-500/12 text-emerald-700 border-emerald-500/30 dark:bg-emerald-500/15 dark:text-emerald-300',
  amber: 'bg-amber-500/12 text-amber-700 border-amber-500/30 dark:bg-amber-500/15 dark:text-amber-300',
  sky: 'bg-sky-500/12 text-sky-700 border-sky-500/30 dark:bg-sky-500/15 dark:text-sky-300',
  violet: 'bg-violet-500/12 text-violet-700 border-violet-500/30 dark:bg-violet-500/15 dark:text-violet-300',
  rose: 'bg-rose-500/12 text-rose-700 border-rose-500/30 dark:bg-rose-500/15 dark:text-rose-300',
  cyan: 'bg-cyan-500/12 text-cyan-700 border-cyan-500/30 dark:bg-cyan-500/15 dark:text-cyan-300',
  indigo: 'bg-indigo-500/12 text-indigo-700 border-indigo-500/30 dark:bg-indigo-500/15 dark:text-indigo-300',
  orange: 'bg-orange-500/12 text-orange-700 border-orange-500/30 dark:bg-orange-500/15 dark:text-orange-300',
  teal: 'bg-teal-500/12 text-teal-700 border-teal-500/30 dark:bg-teal-500/15 dark:text-teal-300',
};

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
 * 按本机时区格式化 YYYY-MM-DD 日期（非法日期返回空串，避免拼出 "NaN-NaN-NaN" 污染字符串大小比较）
 */
export function formatLocalDate(d = new Date()): string {
  if (Number.isNaN(d.getTime())) {
    return '';
  }
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${d.getFullYear()}-${month}-${day}`;
}

/**
 * 将 ISO 字符串安全转换为本地 YYYY-MM-DD 日期键（空值或非法时间返回空串）
 */
export function toSafeLocalDateKey(iso: string | undefined | null): string {
  if (!iso) return '';
  return formatLocalDate(new Date(iso));
}

/**
 * 格式化相对时间说明
 */
export function formatRelativeTime(iso: string, locale: Locale): string {
  if (!iso) return '-';
  const parsedMs = new Date(iso).getTime();
  if (Number.isNaN(parsedMs)) return '-';
  const diffMs = Date.now() - parsedMs;
  const mins = Math.max(0, Math.floor(diffMs / 60_000));

  if (mins < 1) return locale === 'zh' ? '刚刚' : 'just now';
  if (mins < 60) return locale === 'zh' ? `${mins} 分钟前` : `${mins}m ago`;

  const hours = Math.floor(mins / 60);
  if (hours < 24) return locale === 'zh' ? `${hours} 小时前` : `${hours}h ago`;

  const days = Math.floor(hours / 24);
  return locale === 'zh' ? `${days} 天前` : `${days}d ago`;
}

/**
 * 返回不同 AI 工具对应的双主题徽章样式与显示名（覆盖 Orca 全部 30 款工具）
 */
export function getProviderMeta(provider: AgentProvider | 'simulator'): { label: string; badgeClass: string } {
  if (provider === 'simulator') {
    return {
      label: 'Simulator',
      badgeClass: TONE_BADGE_CLASS.violet,
    };
  }
  if (isAgentProvider(provider)) {
    const item = getAgentCatalogItem(provider);
    return {
      label: item.label,
      badgeClass: TONE_BADGE_CLASS[item.tone],
    };
  }
  return {
    label: String(provider),
    badgeClass: TONE_BADGE_CLASS.sky,
  };
}

/**
 * 返回风险类别标签与浅/深双主题高可读颜色样式
 */
export function getRiskCategoryMeta(category: RiskCategory, locale: Locale): { label: string; badgeClass: string } {
  if (category === 'loop_retry') {
    return {
      label: locale === 'zh' ? '死循环重试' : 'Runaway Loop',
      badgeClass: TONE_BADGE_CLASS.amber,
    };
  }
  if (category === 'secret_access') {
    return {
      label: locale === 'zh' ? '敏感凭证读取' : 'Secret Access',
      badgeClass: TONE_BADGE_CLASS.rose,
    };
  }
  return {
    label: locale === 'zh' ? '高危破坏命令' : 'Dangerous Cmd',
    badgeClass: 'bg-red-500/15 text-red-700 border-red-500/35 dark:bg-red-500/20 dark:text-red-300',
  };
}
