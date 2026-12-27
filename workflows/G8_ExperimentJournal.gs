// DEV の試験用。12 のロックを使い、照合・承認確認・追記の順で処理する。
// authorize は現在の運用設定、実験の適格性、判定の根拠を確認する読み取り専用の関数。
// 12 が保持するロックの中から別のロックを取らない。
function akane_g8AcceptExperimentRowWith_(row, deps) {
  return akane_g8TransferWith_(row, {
    env: deps.env, key: deps.key, nowMs: deps.nowMs,
    transact: function(inputs) { return akane_g8WriteExperimentWith_(inputs, deps); }
  });
}

function akane_g8WriteExperimentWith_(inputs, deps) {
  if (deps.env !== 'DEV' || typeof deps.authorize !== 'function' || !Number.isSafeInteger(deps.nowMs)) {
    return { ok: false, code: 'AKANE_G8_JOURNAL_CONTEXT', written: 0 };
  }
  var r = akane_eventsAppendWith_(inputs, {
    withLock: deps.withLock,
    core: function() {
      var now = akane_utilsJstTimestamp_(new Date(deps.nowMs));
      var rows = deps.readEvents();
      if (!Array.isArray(rows)) { throw new Error('AKANE_G8_JOURNAL_UNREADABLE'); }
      var projected = akane_g8ProjectJournal_(rows, inputs, deps.env, now);
      if (projected.length > rows.length && deps.authorize(rows, projected, inputs, now) !== true) {
        throw new Error('AKANE_G8_JOURNAL_NOT_AUTHORIZED');
      }
      return {
        env: deps.env, nowIso: function() { return now; },
        recentRows: function() { return rows; }, append: deps.appendRows
      };
    }
  });
  return { ok: r.ok, code: r.code, written: r.ok ? r.appended : 0, duplicates: r.duplicates,
    retryable: r.retryable === true, writeUnknown: r.writeUnknown === true, haltRecommended: r.haltRecommended === true };
}

// 既存の ID または実験記録の対象キーと衝突する場合は、書き込みの前に拒否する。
function akane_g8ProjectJournal_(rows, inputs, env, now) {
  var byId = Object.create(null);
  var bySubject = Object.create(null);
  var projected = rows.slice();
  var isExperiment = /^(EXPERIMENT_REGISTERED|ASSIGNMENT_ISSUED|DECISION):/;

  rows.forEach(function(raw) {
    if (Array.isArray(raw) && raw.every(function(cell) { return cell === ''; })) { return; }
    var record = akane_eventsRowToRecord_(raw);
    if (!record) { throw new Error('AKANE_G8_JOURNAL_UNREADABLE'); }
    if (record.env !== env) { return; }
    if (isExperiment.test(record.subject_key)) {
      if (record.source !== 'GAS-' + env || record.observed_at > now || record.recorded_at > now) {
        throw new Error('AKANE_G8_JOURNAL_UNREADABLE');
      }
      (bySubject[record.subject_key] || (bySubject[record.subject_key] = [])).push(record);
    }
    (byId[record.event_id] || (byId[record.event_id] = [])).push(record);
  });

  inputs.forEach(function(input) {
    var next = akane_eventsBuildRecord_(input, env, now);
    var same = (byId[next.event_id] || []).concat(bySubject[next.subject_key] || []);
    var content = akane_eventsContentKey_(next);
    if (same.some(function(old) { return old.event_id !== next.event_id || akane_eventsContentKey_(old) !== content; })) {
      throw new Error('AKANE_G8_JOURNAL_CONFLICT');
    }
    if (!same.length) { projected.push(akane_eventsRecordToRow_(next)); }
  });

  return projected;
}
