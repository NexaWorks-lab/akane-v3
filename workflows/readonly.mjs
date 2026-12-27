// 日次・週次の公開レポート。実験・判断・設定には書き込まない。
import { readEventRows } from '../data/sheets.mjs';
import { qualityReport, reportMarkdown } from '../data/quality.mjs';
import { deliveryReport, deliveryMarkdown } from '../data/delivery.mjs';
import { readOutboxRows } from '../config/link.mjs';
import { jstTimestamp } from '../config/issue.mjs';
import { operationState } from '../config/state.mjs';
import { loadPolicy } from '../experiments/card.mjs';
import { summarize } from '../strategy/summary.mjs';
import { dailyPlan } from './cycle.mjs';

const MONITOR_FROM_MS = Date.parse('2026-10-25T14:00:00+09:00');
const STATUSES = new Set(['NO_EXPERIMENT', 'WAIT_ASSIGNMENT', 'WAIT', 'CONTINUE', 'DECIDED', 'ADOPTED',
  'REJECTED_WORSE', 'UNDECIDABLE_QUALITY', 'UNDECIDABLE_SAMPLE', 'EXPIRED']);

export async function readSnapshot({ token, mainId, linkId, fetchImpl }) {
  if (!mainId || !linkId || mainId === linkId) { throw new Error('AKANE_CYCLE_SHEET_TARGET'); }
  const [rows, outboxRows] = await Promise.all([
    readEventRows(token, mainId, fetchImpl), readOutboxRows(token, linkId, fetchImpl)
  ]);
  return { rows, outboxRows };
}

export function reportFor(mode, { rows, outboxRows }, nowMs, policy = loadPolicy()) {
  if (mode !== 'daily' && mode !== 'weekly') { throw new Error('AKANE_CYCLE_MODE'); }
  const env = 'PROD';
  const now = jstTimestamp(nowMs);
  const state = operationState(rows, outboxRows, env);
  const lines = [`## ${mode === 'daily' ? '日次' : '週次'}の読み取り確認`, '',
    `- 受け入れ済みの運用設定の最大版 ${state.maxVersion}`, `- 送信箱の未処理 ${state.pending}件`, ''];

  if (mode === 'daily') {
    const q = qualityReport(rows, env, nowMs, { monitorFromMs: MONITOR_FROM_MS });
    const decision = dailyPlan({ rows, env, now, policy });
    const status = STATUSES.has(decision.status) ? decision.status : 'UNKNOWN';
    lines.push(`- 実験の判定下見 ${status}`, '', reportMarkdown(q), '', deliveryMarkdown(deliveryReport(rows, outboxRows, env, nowMs)));
  } else {
    const { summary } = summarize({ rows, env, now, productSlot: state.previous?.PRODUCT_SLOT ?? policy.config.baseline.params.PRODUCT_SLOT }, policy);
    const last = summary.weeks.at(-1);
    lines.push(`- 直近の集計期間の実投稿 ${last.posts}件`, `- 72時間の計測済み投稿 ${last.measured_72h}件`,
      `- データ品質の注意 ${summary.data_quality.length}件`, '- 提案の実行 GAS 15との接続待ち');
  }
  lines.push('', '設定・判断の書き込みは実機の取り込み確認後に接続します。', '');
  return lines.join('\n');
}
