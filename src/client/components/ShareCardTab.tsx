import React, { useEffect, useRef, useState } from 'react';
import { Check, Copy, Download } from 'lucide-react';
import { DashboardSnapshot } from '../../shared/types';
import { I18N, Locale } from '../../shared/i18n';
import { formatLocalDate, formatTokens, formatUsd } from '../utils/formatters';

interface ShareCardTabProps {
  snapshot: DashboardSnapshot;
  locale: Locale;
  resolvedTheme: 'light' | 'dark';
}

function fitCanvasText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string {
  if (ctx.measureText(text).width <= maxWidth) {
    return text;
  }
  let clipped = text;
  while (clipped.length > 4 && ctx.measureText(`${clipped}...`).width > maxWidth) {
    clipped = clipped.slice(0, -1);
  }
  return `${clipped}...`;
}

/**
 * 社交晒图战报生成器：支持跟随 Orca 浅色/深色主题双外观渲染高清 Retina PNG
 */
export const ShareCardTab: React.FC<ShareCardTabProps> = ({ snapshot, locale, resolvedTheme }) => {
  const t = I18N[locale].share;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [copied, setCopied] = useState(false);
  const [maskProjects, setMaskProjects] = useState(true);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const isLight = resolvedTheme === 'light';
    const w = 960;
    const h = 480;
    canvas.width = w * 2;
    canvas.height = h * 2;
    ctx.scale(2, 2);

    const bgGrad = ctx.createLinearGradient(0, 0, w, h);
    if (isLight) {
      bgGrad.addColorStop(0, '#ffffff');
      bgGrad.addColorStop(0.65, '#f8fafc');
      bgGrad.addColorStop(1, '#ecfdf5');
    } else {
      bgGrad.addColorStop(0, '#0a0a0a');
      bgGrad.addColorStop(0.6, '#141414');
      bgGrad.addColorStop(1, '#0b1915');
    }
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, w, h);

    const glow = ctx.createRadialGradient(820, 90, 10, 820, 90, 320);
    glow.addColorStop(0, isLight ? 'rgba(16, 185, 129, 0.14)' : 'rgba(16, 185, 129, 0.22)');
    glow.addColorStop(1, 'rgba(16, 185, 129, 0)');
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, w, h);

    ctx.strokeStyle = isLight ? '#e5e5e5' : 'rgba(255,255,255,0.12)';
    ctx.lineWidth = 2;
    ctx.strokeRect(24, 24, w - 48, h - 48);

    ctx.fillStyle = isLight ? '#059669' : '#34d399';
    ctx.font = '600 15px -apple-system, BlinkMacSystemFont, sans-serif';
    ctx.fillText(
      locale === 'zh'
        ? '🛡️ AGENT WARDEN · 本地 AI 账单雷达与安全防火墙'
        : '🛡️ AGENT WARDEN · LOCAL AI FLIGHT RECORDER & FIREWALL',
      56,
      70
    );

    ctx.fillStyle = isLight ? '#0a0a0a' : '#f0f0f0';
    ctx.font = 'bold 32px -apple-system, BlinkMacSystemFont, sans-serif';
    ctx.fillText(
      locale === 'zh' ? '我的本地 AI 编程账单与安全守护战报' : 'My AI Coding Agent Telemetry & Shield Report',
      56,
      116
    );

    const totalRisks =
      snapshot.totals.loopCount +
      snapshot.totals.secretAccessCount +
      snapshot.totals.dangerousCommandCount;

    const cards = [
      {
        label: locale === 'zh' ? '缓存命中省下金额' : 'SAVED VIA PROMPT CACHE',
        value: formatUsd(snapshot.totals.cacheSavedUsd),
        sub:
          locale === 'zh'
            ? `累计处理 ${formatTokens(snapshot.totals.totalTokens)} Tokens`
            : `${formatTokens(snapshot.totals.totalTokens)} Total Tokens`,
        color: isLight ? '#059669' : '#34d399',
      },
      {
        label: locale === 'zh' ? '估算 API 等价消耗' : 'EST. API-EQUIVALENT SPEND',
        value: formatUsd(snapshot.totals.estimatedCostUsd),
        sub:
          locale === 'zh'
            ? `已审计 ${snapshot.totals.sessionCount} 个本机会话`
            : `${snapshot.totals.sessionCount} Local Sessions`,
        color: isLight ? '#0284c7' : '#38bdf8',
      },
      {
        label: locale === 'zh' ? '护栏拦截与风险告警' : 'GUARDRAIL & RISKS CAUGHT',
        value: String(totalRisks),
        sub:
          locale === 'zh'
            ? `拦截 ${snapshot.totals.blockedEventsCount} · 高危 ${snapshot.totals.dangerousCommandCount} · 凭证 ${snapshot.totals.secretAccessCount} · 循环 ${snapshot.totals.loopCount}`
            : `Blk ${snapshot.totals.blockedEventsCount} · Cmd ${snapshot.totals.dangerousCommandCount} · Sec ${snapshot.totals.secretAccessCount} · Loop ${snapshot.totals.loopCount}`,
        color: isLight ? '#e11d48' : '#fb7185',
      },
    ];

    cards.forEach((c, idx) => {
      const x = 56 + idx * 288;
      const y = 154;
      ctx.fillStyle = isLight ? '#f5f5f5' : '#171717';
      ctx.fillRect(x, y, 264, 175);
      ctx.strokeStyle = isLight ? '#e5e5e5' : 'rgba(255,255,255,0.09)';
      ctx.lineWidth = 1;
      ctx.strokeRect(x, y, 264, 175);

      ctx.fillStyle = isLight ? '#696969' : '#a1a1aa';
      ctx.font = '500 14px -apple-system, BlinkMacSystemFont, sans-serif';
      ctx.fillText(c.label, x + 22, y + 38);

      ctx.fillStyle = c.color;
      let fontSize = 42;
      ctx.font = `bold ${fontSize}px -apple-system, BlinkMacSystemFont, monospace`;
      while (fontSize > 22 && ctx.measureText(c.value).width > 220) {
        fontSize -= 2;
        ctx.font = `bold ${fontSize}px -apple-system, BlinkMacSystemFont, monospace`;
      }
      ctx.fillText(c.value, x + 22, y + 102);

      ctx.fillStyle = isLight ? '#3f3f46' : '#d4d4d8';
      ctx.font = '400 13px -apple-system, BlinkMacSystemFont, sans-serif';
      ctx.fillText(fitCanvasText(ctx, c.sub, 222), x + 22, y + 142);
    });

    const topNames = snapshot.topProjects
      .slice(0, 3)
      .map((p, idx) => {
        const displayName = maskProjects
          ? locale === 'zh'
            ? `工作区 #${idx + 1}`
            : `Workspace #${idx + 1}`
          : p.projectName;
        return `${displayName} (${formatUsd(p.estimatedCostUsd)})`;
      })
      .join('   ·   ');

    ctx.fillStyle = isLight ? '#52525b' : '#a1a1aa';
    ctx.font = '400 14px -apple-system, BlinkMacSystemFont, sans-serif';
    const rawWorkspaceLine = topNames
      ? `${locale === 'zh' ? '主力工作区' : 'Top Workspaces'}: ${topNames}`
      : '100% Local-First · Zero Cloud Telemetry';
    ctx.fillText(fitCanvasText(ctx, rawWorkspaceLine, w - 112), 56, 382);

    ctx.fillStyle = isLight ? '#71717a' : '#71717a';
    ctx.font = '500 13px -apple-system, BlinkMacSystemFont, monospace';
    ctx.fillText(
      locale === 'zh'
        ? 'Agent Warden · 开源本地 AI 护栏（支持 Claude / Codex / Cursor / OpenCode 等 30+ 工具）'
        : 'Agent Warden · Open-source local guardrail for Claude / Codex / Cursor / OpenCode & 30+ agents',
      56,
      426
    );
  }, [snapshot, locale, maskProjects, resolvedTheme]);

  const handleDownload = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const link = document.createElement('a');
    link.download = `agent-warden-report-${formatLocalDate()}.png`;
    link.href = canvas.toDataURL('image/png');
    link.click();
  };

  const handleCopyImage = async () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    try {
      const blobPromise = new Promise<Blob>((resolve, reject) => {
        canvas.toBlob((blob) => {
          if (blob) resolve(blob);
          else reject(new Error('Canvas blob failed'));
        }, 'image/png');
      });
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blobPromise })]);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      handleDownload();
    }
  };

  return (
    <div className="orca-card rounded-2xl p-6 shadow-xs">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-orca-primary">{t.title}</h2>
          <p className="mt-1 text-xs text-orca-muted">{t.subtitle}</p>
        </div>

        <div className="flex flex-wrap items-center gap-4">
          <label className="flex cursor-pointer items-center gap-2 text-xs text-orca-secondary">
            <input
              type="checkbox"
              checked={maskProjects}
              onChange={(e) => setMaskProjects(e.target.checked)}
              className="h-4 w-4 accent-emerald-600"
            />
            {t.maskProjectsLabel}
          </label>
          <button
            type="button"
            onClick={() => void handleCopyImage()}
            className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-semibold text-white transition hover:bg-emerald-500"
          >
            {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
            {copied ? t.copied : t.copyBtn}
          </button>
          <button
            type="button"
            onClick={handleDownload}
            className="orca-subtle inline-flex items-center gap-2 rounded-xl px-4 py-2 text-xs font-medium text-orca-primary transition hover:opacity-85"
          >
            <Download className="h-4 w-4" />
            {t.downloadBtn}
          </button>
        </div>
      </div>

      <div className="orca-subtle flex justify-center overflow-x-auto rounded-xl p-6">
        <canvas ref={canvasRef} className="w-full max-w-[1040px] rounded-lg shadow-xl" />
      </div>
    </div>
  );
};
