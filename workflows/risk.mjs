// 仕様11章。変更パスからレビューの区分を求める。
import { execFileSync } from 'node:child_process';

const RANKS = ['NONE', 'K1', 'K2a', 'K2b', 'K3', 'K4'];

export function pathRisk(file) {
  if (/^(config\/(constitution|allowlist|registry|baseline)\.json|stats\/thresholds\.json|sim\/(qualification|thresholds-candidate|models|types|scenarios)\.json)$/.test(file)) {
    return 'K4';
  }
  if (/^(\.github|security|config|experiments|strategy|workflows|g0)\//.test(file) || file === 'data/sheets.mjs') { return 'K3'; }
  if (/^(stats|sim)\//.test(file)) { return 'K2b'; }
  if (/^data\//.test(file)) { return 'K2a'; }
  if (file === 'README.md') { return 'K1'; }
  return 'K4';
}

export function changeRisk(paths) {
  let rank = 0;
  for (const file of paths) { rank = Math.max(rank, RANKS.indexOf(pathRisk(file))); }
  return RANKS[rank];
}

export function gitRisk(base) {
  if (typeof base !== 'string' || !/^[0-9a-f]{40}$/.test(base) || /^0+$/.test(base)) {
    return { risk: 'K4', count: null };
  }
  const changed = execFileSync('git', ['diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', base, 'HEAD', '--'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\0').filter(Boolean);
  return { risk: changeRisk(changed), count: changed.length };
}
