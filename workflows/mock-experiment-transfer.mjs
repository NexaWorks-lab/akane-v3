import { readFileSync } from 'node:fs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { outboxRow, sendIdOf, validSendId } from '../config/outbox.mjs';
import { buildRow, validTimestamp } from '../data/events.mjs';
import { readLedger } from '../experiments/journal.mjs';
import { canonicalJson } from '../security/canonical.mjs';
import { hmacHex, sha256Hex } from '../security/bundle.mjs';
import { signExperimentTransfer } from './experiment-transfer.mjs';

export function mockExperimentTransfer(rows) {
  const key = randomBytes(32).toString('hex');
  const source = readFileSync(new URL('./G8_ExperimentTransfer.gs', import.meta.url), 'utf8');
  const receive = runInNewContext(source + '\nakane_g8TransferWith_;', {
    Utilities: { newBlob: (text) => ({ getBytes: () => Buffer.from(text, 'utf8') }) },
    akane_utilsCanonicalJson_: (value) => canonicalJson(JSON.parse(JSON.stringify(value))),
    akane_utilsSha256_: sha256Hex,
    akane_bundlesHmacHex_: hmacHex,
    akane_bundlesSafeEqual_: (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b)),
    akane_bundlesIsHex64_: (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value),
    akane_bundlesTimeMs_: (value) => validTimestamp(value) ? Date.parse(value) : null,
    akane_bundlesValidSendId_: validSendId,
    akane_bundlesSendIdOf_: sendIdOf,
    akane_bundlesEvtId_: (hash) => 'EVT_' + [hash.slice(0, 8), hash.slice(8, 12), hash.slice(12, 16),
      hash.slice(16, 20), hash.slice(20, 32)].join('-')
  });

  return {
    sign: (events, now) => outboxRow(signExperimentTransfer(events, now, key), now),
    receive: (row, now, env = 'DEV') => receive(row, { key, env, nowMs: Date.parse(now), transact(events) {
      const pending = [];
      const identity = (row) => [row[0], row[1], row[2], row[3], row[4], row[6], row[7], row[8], row[9]];
      for (const event of events) {
        const next = buildRow(JSON.parse(JSON.stringify(event)), env, now);
        const same = rows.filter((row) => row?.[7] === env && (row[0] === next[0] || row[2] === next[2]));
        if (same.some((row) => canonicalJson(identity(row)) !== canonicalJson(identity(next)))) {
          return { ok: false, code: 'CONFLICT', written: 0 };
        }
        if (!same.length) { pending.push(next); }
      }
      try {
        if (readLedger([...rows, ...pending], env, now).invalid) { return { ok: false, code: 'JOURNAL', written: 0 }; }
      } catch { return { ok: false, code: 'JOURNAL', written: 0 }; }
      rows.push(...pending);
      return { ok: true, code: null, written: pending.length };
    } })
  };
}
