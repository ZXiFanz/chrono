// 「图表浮层（tooltip）」的纯展示逻辑，不依赖 DOM / Tauri，便于 Vitest 直接测。
//
// 口径（见任务书 P1）：
//   - 柱高与合计用「进入图表的有效数据」全量（含界面隐藏项），不受隐藏影响；
//   - 浮层只列未隐藏的可见项；隐藏项只给匿名秒数/个数，绝不出现名称；
//   - 真正的空桶显示“无使用”；只有隐藏项时仍显示合计，不能显示“无使用”。
import { esc, fmtShort } from "./format";
import type { Totals } from "./stats";

export type TipSummary = {
  /** 该桶全部有效数据的总秒数（含界面隐藏项），与柱高同源。 */
  total: number;
  /** 仅未隐藏应用，按秒数降序。 */
  visible: Array<[string, number]>;
  /** 界面隐藏应用的合计秒数（匿名，不携带名称）。 */
  hiddenSeconds: number;
  /** 界面隐藏应用个数。 */
  hiddenCount: number;
  /** 桶里有没有任何有效数据：区分“空桶”和“全部隐藏”。 */
  hasData: boolean;
};

/** 先算全量，再拆可见/隐藏——合计必须在隐藏过滤之前算好。 */
export function summarizeTip(totals: Totals, isHidden: (name: string) => boolean): TipSummary {
  const all = Object.entries(totals)
    .filter(([, secs]) => secs > 0)
    .sort((a, b) => b[1] - a[1]);
  const visible: Array<[string, number]> = [];
  let hiddenSeconds = 0;
  let hiddenCount = 0;
  for (const [name, secs] of all) {
    if (isHidden(name)) {
      hiddenSeconds += secs;
      hiddenCount++;
    } else {
      visible.push([name, secs]);
    }
  }
  return {
    total: all.reduce((a, [, secs]) => a + secs, 0),
    visible,
    hiddenSeconds,
    hiddenCount,
    hasData: all.length > 0,
  };
}

/**
 * 拼浮层 HTML。displayName 只对可见项调用——隐藏项永远不出现名称（原始名或别名都不会）。
 */
export function renderTipHtml(label: string, tip: TipSummary, displayName: (name: string) => string): string {
  let html = `<div class="tip-title">${label}</div>`;
  if (!tip.hasData) {
    html += `<div class="tip-empty">无使用</div>`;
    return html;
  }
  if (tip.visible.length) {
    // 全量列出（不再截断成"还有 N 个"）：鼠标移进浮层后可直接滚轮翻看
    html += `<div class="tip-list">${tip.visible
      .map(([name, secs]) => `<div class="tip-row"><span>${esc(displayName(name))}</span><span>${fmtShort(secs)}</span></div>`)
      .join("")}</div>`;
  }
  if (tip.hiddenCount > 0) {
    // 匿名摘要：只报个数和总时长，不报名字
    html += `<div class="tip-row tip-hidden"><span>已隐藏 ${tip.hiddenCount} 个应用</span><span>${fmtShort(tip.hiddenSeconds)}</span></div>`;
  }
  html += `<div class="tip-total"><span>合计</span><span>${fmtShort(tip.total)}</span></div>`;
  return html;
}
