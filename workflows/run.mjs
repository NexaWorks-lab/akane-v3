import { appendFileSync } from 'node:fs';
import { mockCycle } from './mock-dev.mjs';
import { readSnapshot, reportFor } from './readonly.mjs';
import { gitRisk } from './risk.mjs';

function summary(md) {
  if (process.env.GITHUB_STEP_SUMMARY) { appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n'); }
}

async function main(mode) {
  if (mode === 'daily' || mode === 'weekly') {
    const snapshot = await readSnapshot({ token: process.env.ACCESS_TOKEN, mainId: process.env.MAIN_SHEET_ID,
      linkId: process.env.LINK_SHEET_ID, fetchImpl: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(60000) }) });
    summary(reportFor(mode, snapshot, Date.now()));
    console.log('G8_READ_ONLY_OK');
  } else if (mode === 'risk') {
    const { risk, count } = gitRisk(process.env.G8_BASE_SHA);
    summary(`## 変更リスク\n\n- 区分 ${risk}\n- 変更パス数 ${count ?? '確認できず'}\n`);
    console.log('G8_CHANGE_RISK_' + risk);
  } else if (mode === 'governance') {
    const result = await mockCycle();
    summary(`## 統治の事前確認\n\n- DEV模擬の判定 ${result.outcome}\n- DEV模擬の復元版 ${result.rollbackVersion}\n- GASの統治設定の受け入れは無効\n`);
    console.log('G8_GOVERNANCE_PREFLIGHT_OK');
  } else {
    throw new Error('AKANE_CYCLE_MODE');
  }
}

try { await main(process.argv[2]); }
catch (error) {
  const code = error instanceof Error && /^AKANE_(?:CYCLE|DATA|LINK|ISSUE|EXPERIMENT)_[A-Z0-9_]{1,72}$/.test(error.message) ?
    error.message : 'AKANE_CYCLE_FAILED';
  summary('## 実行停止\n\n- ' + code + '\n');
  console.error(code);
  process.exitCode = 1;
}
