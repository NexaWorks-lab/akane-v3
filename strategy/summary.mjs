// G7 の要約。実投稿と計測から集計値だけを取り出す。
import { validTimestamp } from '../data/events.mjs';
import { isCount, POLICY, SLOTS } from '../data/quality.mjs';
import { addDays } from '../stats/dataset.mjs';
import { median } from '../stats/robust.mjs';
import { periodOf } from '../experiments/card.mjs';
import { readLedger } from '../experiments/journal.mjs';

const HOUR = 3600000;
const POST_ID = /^[0-9]{1,30}$/;
const WEEK = 7;

function countTotal(values) {
  if (!values.every(isCount)) { return null; }
  const total = values.reduce((a, b) => a + b, 0);
  return isCount(total) ? total : null;
}

function finite(value) { return typeof value === 'number' && Number.isFinite(value) ? value : null; }

function registryValue(param, value) {
  return param.type === 'INT' ? Number.isSafeInteger(value) && value >= param.min && value <= param.max
    : param.values.includes(value);
}

function resultsOf(ledger, registry) {
  return [...ledger.registered.values()].filter((entry) => entry.decision).sort((a, b) =>
    b.decision.judged_on.localeCompare(a.decision.judged_on)).slice(0, 10).map(({ registration, decision }) => {
    const { card } = registration;
    const record = JSON.parse(decision.record_json);
    const { param, from, to } = card.change;
    const rule = registry.params.find((p) => p.name === param && p.experiment === card.type);
    const change = rule && registryValue(rule, from) && registryValue(rule, to) ? { param, from, to } : null;
    const confidence = finite(record.confidence);
    return {
      type: card.type, risk: card.risk, unit: card.unit, metric: card.metric, change,
      period_days: periodOf(card), outcome: decision.outcome, stage: decision.stage,
      judged_on: decision.judged_on, recheck_on: decision.recheck_on,
      estimate: finite(record.estimate), confidence: confidence !== null && confidence >= 0 && confidence <= 1 ? confidence : null,
      thresholds_version: decision.thresholds_version,
      n_a: isCount(record.n?.a) ? record.n.a : null, n_b: isCount(record.n?.b) ? record.n.b : null
    };
  });
}

export function summarize({ rows, env, now, productSlot }, policy) {
  const ledger = readLedger(rows, env, now);
  const { replay } = ledger;
  const stopped = new Set(replay.quarantined);
  for (const anomaly of replay.anomalies) {
    if (anomaly.kind === 'DOUBLE_PUBLISH') { stopped.add(anomaly.subject_key); }
  }
  const source = 'GAS-' + env;
  const lastEpoch = replay.ordered.filter((r) => r.event_type === 'OPERATION_EPOCH' &&
    r.source === source && !stopped.has(r.subject_key)).at(-1)?.observed_at;
  const subject = (key) => {
    const s = replay.subjects[key];
    return !s || stopped.has(key) || s.adopted.source !== source || (lastEpoch && s.adopted.observed_at <= lastEpoch) ? null : s;
  };

  const postIds = new Map();
  for (const key of Object.keys(replay.subjects)) {
    if (!key.startsWith('POST_PUBLISHED:')) { continue; }
    const event = subject(key);
    const id = event?.value.post_id;
    if (typeof id === 'string' && POST_ID.test(id)) { postIds.set(id, (postIds.get(id) ?? 0) + 1); }
  }

  function published(date, slot) {
    const key = 'POST_PUBLISHED:' + date + ':' + slot.id;
    const post = subject(key);
    if (!post || post.corrected) { return null; }
    const { post_id } = post.value;
    const time = Date.parse(post.adopted.observed_at);
    const scheduled = Date.parse(date + 'T' + slot.time + ':00+09:00');
    if (typeof post_id !== 'string' || !POST_ID.test(post_id) || postIds.get(post_id) !== 1 ||
        time < scheduled || time > scheduled + POLICY.SLOT_WINDOW_H * HOUR) { return null; }
    const viewing = subject('METRIC_72H:' + post_id);
    const age = viewing ? Date.parse(viewing.adopted.observed_at) - time : NaN;
    const measured = viewing && viewing.value.missing !== true && viewing.value.posted_at === post.adopted.observed_at &&
      age >= 72 * HOUR && age <= POLICY.METRIC_MAX_AGE_H * HOUR && POLICY.POST_METRICS.every((k) => isCount(viewing.value[k]));
    return { views: measured ? viewing.value.views : null };
  }

  // 20時枠の投稿窓と、そこから96時間の計測窓が閉じた日までを使う。
  const end = addDays(now.slice(0, 10), -5);
  const first = addDays(end, 1 - 2 * WEEK);
  const days = Array.from({ length: 2 * WEEK }, (_, i) => {
    const date = addDays(first, i);
    const posts = SLOTS.map((slot) => ({ product: slot.id === productSlot, published: published(date, slot) }));
    const normalMeasured = posts.filter((p) => !p.product && isCount(p.published?.views)).length;
    const clicks = subject('CLICKS_DAILY:' + date + ':ALL')?.value;
    return { date, published: posts.filter((p) => p.published).length,
      views: posts.map((p) => p.published?.views).filter(isCount), normalMeasured,
      complete: normalMeasured === 3 && posts.every((p) => p.published !== null),
      clicks: clicks && clicks.missing !== true && (clicks.date === undefined || clicks.date === date) &&
        isCount(clicks.total) && isCount(clicks.urls) ? clicks.total : null };
  });
  function followers(date) {
    const f = subject('FOLLOWERS_DAILY:' + date)?.value;
    return f && f.missing !== true && (f.date === undefined || f.date === date) && isCount(f.followers) ? f.followers : null;
  }
  function week(group) {
    const start_date = group[0].date;
    const end_date = group.at(-1).date;
    const before = followers(start_date);
    const after = followers(addDays(end_date, 1));
    const views = group.flatMap((d) => d.views);
    return { start_date, end_date, follows_delta: before === null || after === null ? null : after - before,
      posts: group.reduce((n, day) => n + day.published, 0), measured_72h: views.length,
      median_views_72h: median(views), clicks: countTotal(group.map((d) => d.clicks)) };
  }

  const recentStart = addDays(now.slice(0, 10), -2 * WEEK) + 'T00:00:00+09:00';
  const lastCompletedDay = now.slice(0, 10) + 'T00:00:00+09:00';
  const rowsAdded = rows.filter((row) => validTimestamp(row?.[5]) && row[5] >= recentStart && row[5] < lastCompletedDay).length;
  const coverage = {
    days: days.length,
    normal_measured: days.reduce((n, d) => n + d.normalMeasured, 0),
    complete_days: days.filter((d) => d.complete).length,
    complete_day_pairs: days.slice(0, WEEK).filter((d, i) => d.complete && days[i + WEEK].complete).length
  };
  const issues = ledger.invalid ? ['EVENT_ROW_INVALID'] : [];
  for (const d of days) {
    // 送信結果が不明な枠や隔離した枠を別の枠の成功で置き換えない。
    if (SLOTS.some(({ id }) => stopped.has('POST_PUBLISHED:' + d.date + ':' + id) ||
        subject('POST_RESULT_UNKNOWN:' + d.date + ':' + id))) {
      issues.push('PUBLICATION_UNCERTAIN');
      break;
    }
  }
  return { ledger, rowsAdded, summary: { schema: 1, weeks: [week(days.slice(0, WEEK)), week(days.slice(WEEK))], coverage,
    data_quality: issues, decisions: resultsOf(ledger, policy.config.registry), revenue_measured: false } };
}
