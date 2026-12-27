// DEV 宛ての実験記録の取り込み。日次・週次を実機につなぐまでは模擬試験から呼ぶ。
// deps.transact は、他の実験の検査・既存記録の読み取り・追記を1回の排他内で行う。
// 署名鍵は運用設定・統治設定の鍵と分ける。
function akane_g8TransferWith_(row, deps) {
  function result(ok, code, written) { return { ok: ok, code: code, written: written }; }

  if (deps.env !== 'DEV' || typeof deps.key !== 'string' || !/^[0-9a-f]{64}$/.test(deps.key)) {
    return result(false, 'CONTEXT', 0);
  }
  if (!Array.isArray(row) || row.length !== 3 || !akane_bundlesValidSendId_(row[0]) ||
      akane_bundlesTimeMs_(row[2]) === null) { return result(false, 'ROW', 0); }
  var text = row[1];
  if (typeof text !== 'string' || text.length > 46000 || Utilities.newBlob(text).getBytes().length > 46000) {
    return result(false, 'SIZE', 0);
  }
  if (akane_bundlesSendIdOf_(text) !== row[0]) { return result(false, 'SEND_ID', 0); }

  var message;
  try {
    message = JSON.parse(text);
    if (!message || Object.keys(message).sort().join(',') !== 'env,events,issued_at,signature,v' ||
        message.v !== 1 || message.env !== deps.env || !akane_bundlesIsHex64_(message.signature) ||
        akane_utilsCanonicalJson_(message) !== text) { return result(false, 'FORMAT', 0); }
  } catch (err) { return result(false, 'FORMAT', 0); }

  var signature = message.signature;
  delete message.signature;
  var expected = akane_bundlesHmacHex_(deps.key, 'AKANE_EXPERIMENT_TRANSFER_V1\n' + akane_utilsCanonicalJson_(message));
  if (!akane_bundlesSafeEqual_(signature, expected)) { return result(false, 'SIGNATURE', 0); }

  var issued = akane_bundlesTimeMs_(message.issued_at);
  var now = deps.nowMs;
  if (issued === null || !Number.isSafeInteger(now) ||
      issued > now + 300000 || issued <= now - 86400000) { return result(false, 'TIME', 0); }

  var events = message.events;
  if (!Array.isArray(events) || events.length < 1 || events.length > 2 || !events[0]) { return result(false, 'EVENTS', 0); }
  var types = events.length === 2 ? ['EXPERIMENT_REGISTERED', 'ASSIGNMENT_ISSUED'] : ['DECISION'];
  var id = typeof events[0].subject_key === 'string' ? events[0].subject_key.split(':')[1] : null;
  if (typeof id !== 'string' || !/^EXP_[A-Za-z0-9_-]{1,60}$/.test(id)) { return result(false, 'EVENTS', 0); }
  for (var n = 0; n < events.length; n++) {
    var e = events[n];
    var observed = e && akane_bundlesTimeMs_(e.observed_at);
    if (!e || Object.keys(e).sort().join(',') !== 'event_id,event_type,observed_at,payload,subject_key' ||
        e.event_type !== types[n] || e.subject_key !== types[n] + ':' + id || !e.payload ||
        typeof e.payload !== 'object' || Array.isArray(e.payload) || observed === null ||
        observed > Math.min(issued, now)) { return result(false, 'EVENTS', 0); }
    var hash = akane_utilsSha256_(akane_utilsCanonicalJson_({ env: deps.env, subject_key: e.subject_key,
      observedAt: e.observed_at, payload: e.payload }));
    if (akane_bundlesEvtId_(hash) !== e.event_id) { return result(false, 'EVENTS', 0); }
  }

  return deps.transact(events);
}

/** オーナー手動の下見。試験データを受信し、件数だけを返す。 */
function app_ownerTestG8ExperimentTransfer() {
  if (!akane_systemIsOwner_(akane_systemWho_(akane_systemTriggered_(arguments)))) {
    throw new Error('AKANE_EXPERIMENT_TRANSFER_OWNER_REQUIRED');
  }
  var now = Date.parse('2027-02-01T10:00:00+09:00');
  var at = akane_utilsJstTimestamp_(new Date(now));
  var key = akane_utilsSha256_(Utilities.getUuid());
  var subject = 'DECISION:EXP_G8_CHECK';
  var payload = { outcome: 'UNDECIDABLE_QUALITY' };
  var event = { event_type: 'DECISION', subject_key: subject, observed_at: at, payload: payload,
    event_id: akane_bundlesEvtId_(akane_utilsSha256_(akane_utilsCanonicalJson_({ env: 'DEV', subject_key: subject,
      observedAt: at, payload: payload }))) };
  var message = { v: 1, env: 'DEV', issued_at: at, events: [event] };
  message.signature = akane_bundlesHmacHex_(key, 'AKANE_EXPERIMENT_TRANSFER_V1\n' + akane_utilsCanonicalJson_(message));
  var text = akane_utilsCanonicalJson_(message);
  var count = 0;
  var deps = { env: 'DEV', key: key, nowMs: now, transact: function(events) {
    count += events.length;
    return { ok: true, code: null, written: events.length };
  } };

  var row = [akane_bundlesSendIdOf_(text), text, at];
  var alteredText = text.replace('UNDECIDABLE_QUALITY', 'ADOPTED');
  var accepted = akane_g8TransferWith_(row, deps);
  var altered = akane_g8TransferWith_([akane_bundlesSendIdOf_(alteredText), alteredText, at], deps);
  var expired = akane_g8TransferWith_(row, Object.assign({}, deps, { nowMs: now + 86400000 }));
  var outside = akane_g8TransferWith_(row, Object.assign({}, deps, { env: 'PROD' }));
  if (!accepted.ok || count !== 1 || altered.code !== 'SIGNATURE' || expired.code !== 'TIME' || outside.code !== 'CONTEXT') {
    throw new Error('AKANE_EXPERIMENT_TRANSFER_SELF_TEST');
  }
  console.log('G8_EXPERIMENT_TRANSFER_PASS=4');
  return { pass: 4, fail: 0 };
}
