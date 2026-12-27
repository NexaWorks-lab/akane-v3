import { readFileSync } from 'node:fs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { outboxRow, sendIdOf, validSendId } from '../config/outbox.mjs';
import { checkOperationBody, loadConfig } from '../config/rules.mjs';
import { jstTimestamp } from '../config/issue.mjs';
import { buildRow, contentKey, HEADERS, reconstruct, rowToRecord, validTimestamp } from '../data/events.mjs';
import { readLedger } from '../experiments/journal.mjs';
import { canonicalJson } from '../security/canonical.mjs';
import { hmacHex, sha256Hex } from '../security/bundle.mjs';
import { signExperimentTransfer } from './experiment-transfer.mjs';

function mockAppendWith(events, deps) {
  try {
    const { value } = deps.withLock(() => {
      const core = deps.core();
      const existing = new Map(core.recentRows().map((row) => [row[0], row]));
      const pending = [];
      for (const event of events) {
        const row = buildRow(JSON.parse(JSON.stringify(event)), core.env, core.nowIso());
        const old = existing.get(row[0]);
        if (old && contentKey(rowToRecord(old)) !== contentKey(rowToRecord(row))) {
          throw new Error('AKANE_EVENT_ID_CONFLICT');
        }
        if (!old) { pending.push(row); existing.set(row[0], row); }
      }
      if (pending.length) { core.append(pending); }
      return { ok: true, code: null, appended: pending.length, duplicates: events.length - pending.length };
    });
    return value;
  } catch (error) { return { ok: false, code: error.message, appended: 0, duplicates: 0 }; }
}

export function mockExperimentTransfer(rows, { operationAt, safetyOk } = {}) {
  const config = loadConfig();
  const key = randomBytes(32).toString('hex');
  const source = ['G8_ExperimentTransfer.gs', 'G8_ExperimentJournal.gs', 'G8_ExperimentAdmission.gs',
    '../experiments/G6_ExperimentSlot.gs']
    .map((name) => readFileSync(new URL(name, import.meta.url), 'utf8')).join('\n');
  const { receive, canRegister, canRecordDecision } = runInNewContext(source + '\n({ receive: akane_g8AcceptExperimentRowWith_, canRegister: akane_g8CanRegisterE1_, canRecordDecision: akane_g8CanRecordE1Decision_ });', {
    Utilities: { newBlob: (text) => ({ getBytes: () => Buffer.from(text, 'utf8') }) },
    akane_utilsCanonicalJson_: (value) => canonicalJson(JSON.parse(JSON.stringify(value))),
    akane_utilsSha256_: sha256Hex,
    akane_bundlesHmacHex_: hmacHex,
    akane_bundlesCheckOperationBody_: (body, previous) =>
      checkOperationBody(JSON.parse(JSON.stringify(body)), { ...config, previous }),
    akane_bundlesSafeEqual_: (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b)),
    akane_bundlesIsHex64_: (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value),
    akane_bundlesTimeMs_: (value) => validTimestamp(value) ? Date.parse(value) : null,
    akane_bundlesValidSendId_: validSendId,
    akane_bundlesSendIdOf_: sendIdOf,
    akane_bundlesEvtId_: (hash) => 'EVT_' + [hash.slice(0, 8), hash.slice(8, 12), hash.slice(12, 16),
      hash.slice(16, 20), hash.slice(20, 32)].join('-'),
    akane_utilsJstTimestamp_: (date) => jstTimestamp(Number(date)),
    akane_eventsAppendWith_: mockAppendWith,
    akane_eventsContentKey_: contentKey,
    akane_eventsReconstruct_: reconstruct,
    akane_eventsRowToRecord_: rowToRecord,
    akane_eventsBuildRecord_: (input, env, now) => rowToRecord(buildRow(JSON.parse(JSON.stringify(input)), env, now)),
    akane_eventsRecordToRow_: (record) => HEADERS.map((name) => record[name])
  });

  return {
    sign: (events, now) => outboxRow(signExperimentTransfer(events, now, key), now),
    receive: (row, now, env = 'DEV') => receive(row, { key, env, nowMs: Date.parse(now),
      withLock: (fn) => ({ acquired: true, value: fn() }), readEvents: () => rows.slice(),
      appendRows: (batch) => rows.push(...batch),
      authorize: (before, after, inputs) => {
        try {
          if (inputs[0].event_type === 'EXPERIMENT_REGISTERED' &&
              !canRegister(inputs[0].payload, inputs[1].payload, operationAt?.(now), safetyOk, now)) {
            return false;
          }
          if (inputs[0].event_type === 'DECISION' && !canRecordDecision(before, inputs[0], env, now)) {
            return false;
          }
          return !readLedger(after, env, now).invalid;
        } catch { return false; }
      } })
  };
}
