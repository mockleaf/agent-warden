import React, { useEffect, useRef, useState } from 'react';
import { Check, Copy, Download } from 'lucide-react';
import { DashboardSnapshot } from '../../shared/types';
import { I18N, Locale } from '../../shared/i18n';
import { formatTokens, formatUsd } from '../utils/formatters';

interface ShareCardTabProps {
  snapshot: DashboardSnapshot;
  locale: Locale;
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
 * 社交晒图战报生成器：双语纯净文案、超长目录自动省略防越界，支持一键复制或下载高清 PNG
 */
export const ShareCardTab: React.FC<ShareCardTabProps> = ({ snapshot, locale }) => {
  const t = I18N[locale].share;
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [copied, setCopied] = useState(false);
  const [maskProjects, setMaskProjects] = useState(true);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = 960;
    const h = 480;
    canvas.width = w * 2;
    canvas.height = h * 2;
    ctx.scale(2, 2);

    const bgGrad = ctx.createLinearGradient(0, 0, w, h);
    bgGrad.addColorStop(0, '#070b14');
    bgGrad.addColorStop(0.55, '#0f1b2d');
    bgGrad.addColorStop(1, '#091f1d');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, w, h);

    const glow = ctx.createRadialGradient(820, 90, 10, 820, 90, 320);
    glow.addColorStop(0, 'rgba(16, 185, 129, 0.25)');
    glow.addColorStop(1, 'rgba(16, 185, 129, 0)');
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, w, h);

    ctx.strokeStyle = 'rgba(255,255,255,0.12)';
    ctx.lineWidth = 2;
    ctx.strokeRect(24, 24, w - 48, h - 48);

    ctx.fillStyle = '#34d399';
    ctx.font = '600 15px -apple-system, BlinkMacSystemFont, sans-serif';
    ctx.fillText(
      locale === 'zh'
        ? '🛡️ AGENT WARDEN · 本地 AI 账单雷达与安全防火墙'
        : '🛡️ AGENT WARDEN · LOCAL AI FLIGHT RECORDER & FIREWALL',
      56,
      70
    );

    ctx.fillStyle = '#ffffff';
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
        label: locale === 'zh' ? '缓存与护栏累计省下' : 'CACHE & GUARDRAIL SAVED',
        value: formatUsd(snapshot.totals.totalProtectedUsd),
        sub:
          locale === 'zh'
            ? `累计处理 ${formatTokens(snapshot.totals.totalTokens)} Tokens`
            : `${formatTokens(snapshot.totals.totalTokens)} Total Tokens`,
        color: '#34d399',
      },
      {
        label: locale === 'zh' ? '估算 API 等价消耗' : 'EST. API-EQUIVALENT SPEND',
        value: formatUsd(snapshot.totals.estimatedCostUsd),
        sub:
          locale === 'zh'
            ? `已审计 ${snapshot.totals.sessionCount} 个本机会话`
            : `${snapshot.totals.sessionCount} Local Sessions`,
        color: '#38bdf8',
      },
      {
        label: locale === 'zh' ? '识别死循环与高危动作' : 'LOOPS & RISKS FLAGGED',
        value: String(totalRisks),
        sub:
          locale === 'zh'
            ? `死循环 ${snapshot.totals.loopCount} · 敏感凭证 ${snapshot.totals.secretAccessCount}`
            : `Loops ${snapshot.totals.loopCount} · Secrets ${snapshot.totals.secretAccessCount}`,
        color: '#fb7185',
      },
    ];

    cards.forEach((c, idx) => {
      const x = 56 + idx * 288;
      const y = 154;
      ctx.fillStyle = 'rgba(15, 23, 42, 0.84)';
      ctx.fillRect(x, y, 264, 175);
      ctx.strokeStyle = 'rgba(255,255,255,0.09)';
      ctx.lineWidth = 1;
      ctx.strokeRect(x, y, 264, 175);

      ctx.fillStyle = '#94a3b8';
      ctx.font = '500 14px -apple-system, BlinkMacSystemFont, sans-serif';
      ctx.fillText(c.label, x + 22, y + 38);

      ctx.fillStyle = c.color;
      ctx.font = 'bold 42px -apple-system, BlinkMacSystemFont, monospace';
      ctx.fillText(c.value, x + 22, y + 102);

      ctx.fillStyle = '#cbd5e1';
      ctx.font = '400 14px -apple-system, BlinkMacSystemFont, sans-serif';
      ctx.fillText(c.sub, x + 22, y + 142);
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

    ctx.fillStyle = '#94a3b8';
    ctx.font = '400 14px -apple-system, BlinkMacSystemFont, sans-serif';
    const rawWorkspaceLine = topNames
      ? `${locale === 'zh' ? '主力工作区' : 'Top Workspaces'}: ${topNames}`
      : '100% Local-First · Zero Cloud Telemetry';
    ctx.fillText(fitCanvasText(ctx, rawWorkspaceLine, w - 112), 56, 382);

    ctx.fillStyle = '#64748b';
    ctx.font = '500 13px -apple-system, BlinkMacSystemFont, monospace';
    // 底部只放项目名称与定位，不写个人账号，避免每张分享图都带出作者账号信息
    ctx.fillText(
      locale === 'zh'
        ? 'Agent Warden · 开源本地 AI 护栏（Codex / Claude Code / Gemini）· 金额为估算值'
        : 'Agent Warden · Open-source local guardrail for Codex / Claude Code / Gemini · Costs are estimates',
      56,
      426
    );
  }, [snapshot, locale, maskProjects]);

  const handleDownload = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const link = document.createElement('a');
    link.download = `agent-warden-report-${new Date().toISOString().slice(0, 10)}.png`;
    link.href = canvas.toDataURL('image/png');
    link.click();
  };

  const handleCopyImage = async () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.toBlob(async (blob) => {
      if (!blob) return;
      try {
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      } catch {
        handleDownload();
      }
    }, 'image/png');
  };

  return (
    <div className="rounded-2xl border border-white/10 bg-[#0f1624] p-6">
      <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-lg font-semibold text-white">{t.title}</h2>
          <p className="mt-1 text-xs text-slate-400">{t.subtitle}</p>
        </div>

        <div className="flex flex-wrap items-center gap-4">
          <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-300">
            <input
              type="checkbox"
              checked={maskProjects}
              onChange={(e) => setMaskProjects(e.target.checked)}
              className="h-4 w-4 accent-emerald-500"
            />
            {t.maskProjectsLabel}
          </label>
          <button
            type="button"
            onClick={() => void handleCopyImage()}
            className="inline-flex items-center gap-2 rounded-xl bg-emerald-500 px-4 py-2 text-xs font-semibold text-slate-950 transition hover:bg-emerald-400"
          >
            {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
            {copied ? t.copied : t.copyBtn}
          </button>
          <button
            type="button"
            onClick={handleDownload}
            className="inline-flex items-center gap-2 rounded-xl border border-white/15 bg-slate-900 px-4 py-2 text-xs font-medium text-slate-200 transition hover:bg-slate-800"
          >
            <Download className="h-4 w-4" />
            {t.downloadBtn}
          </button>
        </div>
      </div>

      <div className="flex justify-center overflow-x-auto rounded-xl border border-white/5 bg-slate-950/70 p-4">
        <canvas ref={canvasRef} className="max-w-full rounded-lg shadow-2xl" style={{ width: 860 }} />
      </div>
    </div>
  );
};
