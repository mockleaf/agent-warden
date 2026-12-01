import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface ModelRate {
  /** 每百万普通输入 Token 单价（美元） */
  inputPerMillion: number;
  /** 每百万命中缓存输入 Token 单价（美元） */
  cachedInputPerMillion: number;
  /** 每百万输出 Token 单价（美元） */
  outputPerMillion: number;
  /** 默认最大上下文窗口大小 */
  contextWindow: number;
}

/**
 * 用户自定义单价规则：模型名包含 match 子串（不区分大小写）即命中
 */
export interface PricingOverrideRule extends ModelRate {
  match: string;
}

/**
 * 多模型等价 API 账单与缓存节省估算器。
 * 内置单价只是粗略估算值，用户可在 ~/.agent-warden/pricing.json 中按模型覆盖。
 */
export class PricingCalculator {
  private static readonly CACHE_TTL_MS = 2_000;
  private static configDir = path.join(os.homedir(), '.agent-warden');
  private static overrideCache: {
    checkedAtMs: number;
    mtimeMs: number | null;
    size: number;
    rules: PricingOverrideRule[];
  } | null = null;

  /**
   * 切换自定义单价配置目录（主要用于测试隔离，切换时立即清空缓存）
   */
  public static setConfigDir(dir: string): void {
    PricingCalculator.configDir = dir;
    PricingCalculator.overrideCache = null;
  }

  /**
   * 主动检查一次 pricing.json 最新状态并返回单价版本标识（供快照扫描入口调用：改价立即生效，且快照内部复用缓存不重复查盘）
   */
  public static refreshOverrides(): string {
    if (PricingCalculator.overrideCache) {
      PricingCalculator.overrideCache.checkedAtMs = 0;
    }
    PricingCalculator.loadOverrideRules();
    const cache = PricingCalculator.overrideCache;
    const tag = cache && cache.mtimeMs !== null ? `${cache.mtimeMs}:${cache.size}` : 'default';
    return `${PricingCalculator.configDir}:${tag}`;
  }

  /**
   * 读取 pricing.json 中的自定义单价规则（带 2 秒短时缓存与修改时间校验，避免批量折算账单时重复访问磁盘）
   */
  public static loadOverrideRules(): PricingOverrideRule[] {
    const now = Date.now();
    if (
      PricingCalculator.overrideCache &&
      now - PricingCalculator.overrideCache.checkedAtMs < PricingCalculator.CACHE_TTL_MS
    ) {
      return PricingCalculator.overrideCache.rules;
    }

    const filePath = path.join(PricingCalculator.configDir, 'pricing.json');
    try {
      const stat = fs.statSync(filePath, { throwIfNoEntry: false });
      if (!stat) {
        PricingCalculator.overrideCache = { checkedAtMs: now, mtimeMs: null, size: 0, rules: [] };
        return [];
      }
      if (
        PricingCalculator.overrideCache &&
        PricingCalculator.overrideCache.mtimeMs === stat.mtimeMs &&
        PricingCalculator.overrideCache.size === stat.size
      ) {
        PricingCalculator.overrideCache.checkedAtMs = now;
        return PricingCalculator.overrideCache.rules;
      }

      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as { rules?: unknown };
      const rules: PricingOverrideRule[] = [];
      if (Array.isArray(raw.rules)) {
        for (const item of raw.rules as Array<Record<string, unknown>>) {
          const isValidNumber = (v: unknown) => typeof v === 'number' && Number.isFinite(v) && v >= 0;
          if (
            typeof item.match === 'string' &&
            item.match.trim() &&
            isValidNumber(item.inputPerMillion) &&
            isValidNumber(item.cachedInputPerMillion) &&
            isValidNumber(item.outputPerMillion)
          ) {
            rules.push({
              match: item.match.trim().toLowerCase(),
              inputPerMillion: item.inputPerMillion as number,
              cachedInputPerMillion: item.cachedInputPerMillion as number,
              outputPerMillion: item.outputPerMillion as number,
              contextWindow: isValidNumber(item.contextWindow) ? (item.contextWindow as number) : 200_000,
            });
          }
        }
      }
      PricingCalculator.overrideCache = { checkedAtMs: now, mtimeMs: stat.mtimeMs, size: stat.size, rules };
      return rules;
    } catch {
      PricingCalculator.overrideCache = { checkedAtMs: now, mtimeMs: null, size: 0, rules: [] };
      return [];
    }
  }

  /**
   * 根据模型名称匹配单价：先查用户自定义规则，再按内置估算规则（轻量型号优先于同品牌通用型号）
   */
  public static getRateForModel(modelName: string): ModelRate {
    const normalized = (modelName || '').toLowerCase();

    for (const rule of PricingCalculator.loadOverrideRules()) {
      if (normalized.includes(rule.match)) {
        return {
          inputPerMillion: rule.inputPerMillion,
          cachedInputPerMillion: rule.cachedInputPerMillion,
          outputPerMillion: rule.outputPerMillion,
          contextWindow: rule.contextWindow,
        };
      }
    }

    if (normalized.includes('opus')) {
      return { inputPerMillion: 15.0, cachedInputPerMillion: 1.5, outputPerMillion: 75.0, contextWindow: 200_000 };
    }
    if (normalized.includes('haiku')) {
      return { inputPerMillion: 0.8, cachedInputPerMillion: 0.08, outputPerMillion: 4.0, contextWindow: 200_000 };
    }
    if (normalized.includes('claude') || normalized.includes('sonnet')) {
      return { inputPerMillion: 3.0, cachedInputPerMillion: 0.3, outputPerMillion: 15.0, contextWindow: 200_000 };
    }
    if (normalized.includes('flash')) {
      return { inputPerMillion: 0.3, cachedInputPerMillion: 0.075, outputPerMillion: 2.5, contextWindow: 1_000_000 };
    }
    if (normalized.includes('gemini')) {
      return { inputPerMillion: 2.0, cachedInputPerMillion: 0.25, outputPerMillion: 10.0, contextWindow: 1_000_000 };
    }
    // 覆盖 gpt-5.x / gpt-6.x / codex / o 系列等 OpenAI 模型
    if (/\bgpt-|codex|\bo[1-9]/.test(normalized)) {
      return { inputPerMillion: 2.0, cachedInputPerMillion: 0.5, outputPerMillion: 8.0, contextWindow: 272_000 };
    }
    if (normalized.includes('deepseek')) {
      return { inputPerMillion: 0.55, cachedInputPerMillion: 0.14, outputPerMillion: 2.19, contextWindow: 128_000 };
    }
    if (normalized.includes('qwen') || normalized.includes('qwq')) {
      return { inputPerMillion: 0.8, cachedInputPerMillion: 0.2, outputPerMillion: 3.2, contextWindow: 131_072 };
    }
    if (normalized.includes('kimi') || normalized.includes('moonshot')) {
      return { inputPerMillion: 0.85, cachedInputPerMillion: 0.2, outputPerMillion: 3.0, contextWindow: 256_000 };
    }
    if (normalized.includes('glm') || normalized.includes('zcode')) {
      return { inputPerMillion: 0.7, cachedInputPerMillion: 0.18, outputPerMillion: 2.8, contextWindow: 128_000 };
    }
    if (normalized.includes('grok')) {
      return { inputPerMillion: 3.0, cachedInputPerMillion: 0.75, outputPerMillion: 15.0, contextWindow: 256_000 };
    }
    if (normalized.includes('mistral') || normalized.includes('codestral') || normalized.includes('devstral')) {
      return { inputPerMillion: 0.6, cachedInputPerMillion: 0.15, outputPerMillion: 1.8, contextWindow: 256_000 };
    }

    // 兜底通用主流大模型均价
    return { inputPerMillion: 2.5, cachedInputPerMillion: 0.35, outputPerMillion: 10.0, contextWindow: 200_000 };
  }

  /**
   * 计算未提前四舍五入的精确浮点花费与缓存节省（用于多轮累加，防止轻量模型单步低于 $0.00005 被过早抹零）
   */
  public static calculateRawCost(
    modelName: string,
    uncachedInputTokens: number,
    cachedInputTokens: number,
    outputTokens: number
  ): { estimatedCostUsd: number; cacheSavedUsd: number; contextWindowLimit: number } {
    const rate = PricingCalculator.getRateForModel(modelName);
    const safeUncached = Math.max(0, uncachedInputTokens);
    const safeCached = Math.max(0, cachedInputTokens);
    const safeOutput = Math.max(0, outputTokens);

    const inputCost = (safeUncached / 1_000_000) * rate.inputPerMillion;
    const cachedCost = (safeCached / 1_000_000) * rate.cachedInputPerMillion;
    const outputCost = (safeOutput / 1_000_000) * rate.outputPerMillion;

    const savedRate = Math.max(0, rate.inputPerMillion - rate.cachedInputPerMillion);
    const cacheSavedUsd = (safeCached / 1_000_000) * savedRate;

    return {
      estimatedCostUsd: inputCost + cachedCost + outputCost,
      cacheSavedUsd,
      contextWindowLimit: rate.contextWindow,
    };
  }

  /**
   * 计算估算花费与缓存命中省下的金额（四舍五入至 4 位小数）
   * @param uncachedInputTokens 未命中缓存的新增输入字数
   * @param cachedInputTokens 命中缓存复用的输入字数
   * @param outputTokens 模型生成（含思考推理）输出字数
   */
  public static calculateCost(
    modelName: string,
    uncachedInputTokens: number,
    cachedInputTokens: number,
    outputTokens: number
  ): { estimatedCostUsd: number; cacheSavedUsd: number; contextWindowLimit: number } {
    const raw = PricingCalculator.calculateRawCost(
      modelName,
      uncachedInputTokens,
      cachedInputTokens,
      outputTokens
    );
    return {
      estimatedCostUsd: Number(raw.estimatedCostUsd.toFixed(4)),
      cacheSavedUsd: Number(raw.cacheSavedUsd.toFixed(4)),
      contextWindowLimit: raw.contextWindowLimit,
    };
  }
}
