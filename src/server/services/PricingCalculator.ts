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
 * 多模型等价 API 账单与缓存节省计算器
 */
export class PricingCalculator {
  /**
   * 根据模型名称匹配近似公开 API 费率
   */
  public static getRateForModel(modelName: string): ModelRate {
    const normalized = (modelName || '').toLowerCase();

    if (normalized.includes('opus')) {
      return {
        inputPerMillion: 15.0,
        cachedInputPerMillion: 1.5,
        outputPerMillion: 75.0,
        contextWindow: 200_000,
      };
    }

    // 先匹配轻量型号 haiku，避免被后续通用的 claude 分支提前拦截
    if (normalized.includes('haiku')) {
      return {
        inputPerMillion: 0.8,
        cachedInputPerMillion: 0.08,
        outputPerMillion: 4.0,
        contextWindow: 200_000,
      };
    }

    if (normalized.includes('claude') || normalized.includes('sonnet')) {
      return {
        inputPerMillion: 3.0,
        cachedInputPerMillion: 0.3,
        outputPerMillion: 15.0,
        contextWindow: 200_000,
      };
    }

    if (normalized.includes('codex') || normalized.includes('gpt-5') || normalized.includes('o3')) {
      return {
        inputPerMillion: 2.0,
        cachedInputPerMillion: 0.5,
        outputPerMillion: 8.0,
        contextWindow: 272_000,
      };
    }

    // 先匹配轻量型号 flash，避免被后续通用的 gemini 分支提前拦截
    if (normalized.includes('flash')) {
      return {
        inputPerMillion: 0.3,
        cachedInputPerMillion: 0.075,
        outputPerMillion: 2.5,
        contextWindow: 1_000_000,
      };
    }

    if (normalized.includes('gemini') || normalized.includes('carbon') || normalized.includes('pro')) {
      return {
        inputPerMillion: 2.0,
        cachedInputPerMillion: 0.25,
        outputPerMillion: 10.0,
        contextWindow: 1_000_000,
      };
    }

    // 兜底通用主流大模型均价
    return {
      inputPerMillion: 2.5,
      cachedInputPerMillion: 0.35,
      outputPerMillion: 10.0,
      contextWindow: 200_000,
    };
  }

  /**
   * 计算等价花费与缓存命中省下的金额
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
    const rate = PricingCalculator.getRateForModel(modelName);
    const safeUncached = Math.max(0, uncachedInputTokens);
    const safeCached = Math.max(0, cachedInputTokens);
    const safeOutput = Math.max(0, outputTokens);

    const inputCost = (safeUncached / 1_000_000) * rate.inputPerMillion;
    const cachedCost = (safeCached / 1_000_000) * rate.cachedInputPerMillion;
    const outputCost = (safeOutput / 1_000_000) * rate.outputPerMillion;

    // 如果没有缓存复用，这部分输入原本需要按全价计费
    const savedRate = Math.max(0, rate.inputPerMillion - rate.cachedInputPerMillion);
    const cacheSavedUsd = (safeCached / 1_000_000) * savedRate;

    return {
      estimatedCostUsd: Number((inputCost + cachedCost + outputCost).toFixed(4)),
      cacheSavedUsd: Number(cacheSavedUsd.toFixed(4)),
      contextWindowLimit: rate.contextWindow,
    };
  }
}
