# G4 stats：参照値（試験データ）を作る。Node の実装とは別に、numpy・scipy で独立に計算する。
#   python3 -I stats/make-vectors.py > stats/vectors.json
# CI では使わない（参照値を作り直すときだけ。結果の vectors.json をコミットする）。
# 再現性の確かめ方（レビュー推奨3）：
#   1. python3 -I stats/make-vectors.py > /tmp/g4-vectors.json
#   2. diff -q stats/vectors.json /tmp/g4-vectors.json   （差がなければ、コミット済みの参照値はこの実装から作られたもの）
#   - 乱数は種を固定（numpy の default_rng(20261220) と mulberry32）。出力の generator に numpy・scipy の版を記録する。
#   - numpy・scipy の版が違うと、最後の桁が変わることがある。そのときは Node の試験（許容誤差 1e−12＋1e−9×|b|）が通ることを確かめる。
import json, math, hashlib, sys
import numpy as np
from scipy import stats as st
from scipy import special as sp

TOL_RANK = 1e-10
TOL_CR2 = 1e-10

def cr2(rows):
    days = sorted(set(r['date'] for r in rows))
    nA = sum(1 for r in rows if r['applied'] == 'A'); nB = len(rows) - nA
    if len(days) < 2: return {'ok': False, 'code': 'NOT_ENOUGH_CLUSTERS'}
    if nA == 0 or nB == 0: return {'ok': False, 'code': 'NO_CONTRAST'}
    roles = sorted(set(r['role'] for r in rows))
    cols = ['(intercept)', 'B'] + ['role:' + x for x in roles[1:]]
    X = np.array([[1.0, 1.0 if r['applied'] == 'B' else 0.0] + [1.0 if r['role'] == x else 0.0 for x in roles[1:]] for r in rows])
    y = np.array([r['y'] for r in rows])
    def rk(M):
        if M.shape[1] == 0: return 0
        s = np.linalg.svd(M, compute_uv=False)
        return int(np.sum(s * s > TOL_RANK * (s[0] * s[0])))
    if rk(X) - rk(np.delete(X, 1, axis=1)) != 1:
        return {'ok': False, 'code': 'DELTA_NOT_IDENTIFIED'}
    dropped = []
    j = X.shape[1] - 1
    while j >= 2:
        if rk(X) == X.shape[1]: break
        W = np.delete(X, j, axis=1)
        if rk(W) == rk(X):
            dropped.insert(0, cols[j]); X = W; cols = cols[:j] + cols[j+1:]
        j -= 1
    XtX = X.T @ X
    ev = np.linalg.eigvalsh(XtX)
    if not (ev.max() > 0 and ev.min() > TOL_RANK * ev.max()):
        return {'ok': False, 'code': 'SINGULAR'}
    bread = np.linalg.inv(XtX)
    beta = bread @ X.T @ y
    e = y - X @ beta
    p = X.shape[1]
    meat = np.zeros((p, p))
    for d in days:
        idx = [i for i, r in enumerate(rows) if r['date'] == d]
        Xg = X[idx]; eg = e[idx]
        M = np.eye(len(idx)) - Xg @ bread @ Xg.T
        w, V = np.linalg.eigh(M)
        if not (w.min() > TOL_CR2): return {'ok': False, 'code': 'CR2_ADJUST_FAILED'}
        A = V @ np.diag(1 / np.sqrt(w)) @ V.T
        u = Xg.T @ A @ eg
        meat += np.outer(u, u)
    Vc = bread @ meat @ bread
    return {'ok': True, 'estimate': float(beta[1]), 'se': float(math.sqrt(Vc[1, 1])), 'df': len(days) - 1,
            'clusters': len(days), 'dropped': dropped}

def paired(pairs):
    k = len(pairs)
    if k < 2: return {'ok': False, 'code': 'NOT_ENOUGH_CLUSTERS'}
    d = np.array([p['b'] - p['a'] for p in pairs])
    sd = float(np.std(d, ddof=1))
    if not sd > 0: return {'ok': False, 'code': 'ZERO_VARIANCE'}
    return {'ok': True, 'estimate': float(d.mean()), 'se': sd / math.sqrt(k), 'df': k - 1, 'clusters': k, 'dropped': []}

def posterior(est, metric, margin):
    df = est['df']; m = est['estimate']; s = est['se']
    bw = math.log(1 - margin) if metric == 'VIEWS' else -margin
    q = st.t.ppf(0.975, df)
    return {'p_improve': float(st.t.sf(-m / s, df)), 'p_worse': float(st.t.cdf(-m / s, df)),
            'p_big_worse': float(st.t.cdf((bw - m) / s, df)), 'interval_95': [m - q * s, m + q * s]}

# mulberry32（Node の rng.mjs と同じ列）
def mulberry32(seed):
    a = [seed & 0xffffffff]
    def nxt():
        a[0] = (a[0] + 0x6D2B79F5) & 0xffffffff
        t = a[0]
        t = ((t ^ (t >> 15)) * (t | 1)) & 0xffffffff
        t ^= (t + (((t ^ (t >> 7)) * (t | 61)) & 0xffffffff)) & 0xffffffff
        return (t ^ (t >> 14)) & 0xffffffff
    return nxt

def seed_of(text):
    return int(hashlib.sha256(text.encode('utf-8')).hexdigest()[:8], 16)

def median_check(clusters, metric):
    a = [x for c in clusters for x in c['A']]; b = [x for c in clusters for x in c['B']]
    if not a or not b: return None
    ma = float(np.median(a)); mb = float(np.median(b)); diff = mb - ma
    return {'median_a': ma, 'median_b': mb, 'median_diff': diff,
            'median_ratio_raw': (mb / ma if ma > 0 else None) if metric == 'VIEWS' else None,
            'direction': '+' if diff > 0 else ('-' if diff < 0 else '0'),
            'ratio_reason': 'MEDIAN_A_ZERO' if metric == 'VIEWS' and not ma > 0 else None}

def boot(clusters, metric, seed, reps=2000, ratio=0.9):
    nxt = mulberry32(seed); n = len(clusters); vals = []
    if n == 0: return {'interval': None, 'valid': 0, 'reason': 'BOOTSTRAP_INSUFFICIENT'}
    for _ in range(reps):
        a = []; b = []
        for _ in range(n):
            c = clusters[int((nxt() / 4294967296.0) * n)]
            a += c['A']; b += c['B']
        if not a or not b: continue
        ma = float(np.median(a)); mb = float(np.median(b))
        if metric == 'VIEWS':
            if not ma > 0: continue
            vals.append(mb / ma)
        else:
            vals.append(mb - ma)
    if len(vals) < reps * ratio: return {'interval': None, 'valid': len(vals), 'reason': 'BOOTSTRAP_INSUFFICIENT'}
    vals.sort()
    at = lambda q: vals[max(1, math.ceil(q * len(vals))) - 1]
    return {'interval': [at(0.025), at(0.975)], 'valid': len(vals), 'reason': None}

rng = np.random.default_rng(20261220)

def post_rows(days, per_day, roles, effect, day_sd=0.3, noise=0.8, b_share=0.5, confound=False, zero_share=0.0):
    rows = []
    for di in range(days):
        date = '2027-01-%02d' % (di + 1)
        u = rng.normal(0, day_sd)
        for k in range(per_day):
            role = roles[k % len(roles)]
            if confound:
                applied = 'B' if role == roles[-1] else 'A'
            else:
                applied = 'B' if rng.random() < b_share else 'A'
            mu = 5.0 + (0.3 if role == roles[0] else 0.0) + (effect if applied == 'B' else 0.0) + u
            views = 0.0 if rng.random() < zero_share else float(np.round(np.expm1(max(0.0, mu + rng.normal(0, noise)))))
            rows.append({'date': date, 'role': role, 'applied': applied, 'raw': views, 'y': math.log1p(views)})
    return rows

cases_post = []
specs = [
  ('basic_no_effect', dict(days=14, per_day=3, roles=['R1', 'R2', 'R3'], effect=0.0)),
  ('basic_positive', dict(days=28, per_day=3, roles=['R1', 'R2', 'R3'], effect=0.3)),
  ('basic_negative', dict(days=28, per_day=3, roles=['R1', 'R2', 'R3'], effect=-0.4)),
  ('one_role', dict(days=10, per_day=2, roles=['ONLY'], effect=0.1)),
  ('uneven_clusters', dict(days=7, per_day=5, roles=['R1', 'R2'], effect=0.2, day_sd=0.6)),
  ('two_clusters', dict(days=2, per_day=4, roles=['R1', 'R2'], effect=0.2)),
  ('heavy_noise', dict(days=21, per_day=4, roles=['R1', 'R2', 'R3', 'R4'], effect=0.0, noise=1.5)),
  ('confounded', dict(days=10, per_day=2, roles=['R1', 'R2'], effect=0.2, confound=True)),
  ('many_zeros', dict(days=14, per_day=3, roles=['R1', 'R2'], effect=0.0, zero_share=0.6)),
]
for name, kw in specs:
    rows = post_rows(**kw)
    if name == 'uneven_clusters':
        rows = [r for i, r in enumerate(rows) if not (r['date'] == '2027-01-03' and i % 5 > 1)]
    est = cr2([{k: r[k] for k in ('date', 'role', 'applied', 'y')} for r in rows])
    out = {'name': name, 'rows': rows, 'expect': est}
    if est['ok']:
        out['posterior_views_m020'] = posterior(est, 'VIEWS', 0.20)
    byday = {}
    for r in rows: byday.setdefault(r['date'], {'A': [], 'B': []})[r['applied']].append(r['raw'])
    clusters = [byday[d] for d in sorted(byday)]
    seed = seed_of('EXP_' + name + ':FINAL:2027-02-01')
    out['seed_text'] = 'EXP_' + name + ':FINAL:2027-02-01'
    out['seed'] = seed
    out['median'] = median_check(clusters, 'VIEWS')
    out['bootstrap'] = boot(clusters, 'VIEWS', seed)
    cases_post.append(out)

# 境界：DELTA が役割で説明しきれる（B が1つの役割だけ・その役割は全部 B）
cases_post_extra = []
rows = [{'date': '2027-01-0%d' % d, 'role': 'R%d' % (1 + i % 2), 'applied': 'B' if i % 2 else 'A', 'y': float(1 + d + i), 'raw': 0.0}
        for d in range(1, 6) for i in range(2)]
cases_post_extra.append({'name': 'role_equals_condition', 'rows': rows, 'expect': cr2(rows)})
rows = [{'date': '2027-01-01', 'role': 'R1', 'applied': 'A', 'y': 1.0, 'raw': 1.0}, {'date': '2027-01-01', 'role': 'R1', 'applied': 'B', 'y': 2.0, 'raw': 2.0}]
cases_post_extra.append({'name': 'one_cluster', 'rows': rows, 'expect': cr2(rows)})
rows = [{'date': '2027-01-0%d' % d, 'role': 'R1', 'applied': 'A', 'y': float(d), 'raw': 0.0} for d in range(1, 5)]
cases_post_extra.append({'name': 'only_a', 'rows': rows, 'expect': cr2(rows)})
# 1日に1件だけの B（その日の残差の調整が作れない場面になりうる）
rows = [{'date': '2027-01-01', 'role': 'R1', 'applied': 'B', 'y': 3.0, 'raw': 0.0}] + \
       [{'date': '2027-01-0%d' % d, 'role': 'R1', 'applied': 'A', 'y': float(d) * 0.7, 'raw': 0.0} for d in range(2, 6)]
cases_post_extra.append({'name': 'single_b_day', 'rows': rows, 'expect': cr2(rows)})

cases_paired = []
for name, k, eff, sd, metric in [('views_pairs', 14, 0.2, 0.3, 'VIEWS'), ('follows_pairs', 14, -1.5, 2.0, 'FOLLOWS'),
                                 ('two_pairs', 2, 0.1, 0.5, 'VIEWS'), ('follows_negative_values', 7, 0.5, 3.0, 'FOLLOWS')]:
    pairs = []
    for i in range(k):
        if metric == 'VIEWS':
            ra = float(np.round(np.expm1(5 + rng.normal(0, sd)))); rb = float(np.round(np.expm1(5 + eff + rng.normal(0, sd))))
            pairs.append({'a': math.log1p(ra), 'b': math.log1p(rb), 'raw_a': ra, 'raw_b': rb})
        else:
            ra = float(np.round(rng.normal(1, sd))); rb = float(np.round(rng.normal(1 + eff, sd)))
            pairs.append({'a': ra, 'b': rb, 'raw_a': ra, 'raw_b': rb})
    est = paired(pairs)
    out = {'name': name, 'metric': metric, 'pairs': pairs, 'expect': est}
    if est['ok']:
        out['posterior'] = posterior(est, metric, 0.20 if metric == 'VIEWS' else 2.0)
    clusters = [{'A': [p['raw_a']], 'B': [p['raw_b']]} for p in pairs]
    out['seed'] = seed_of('EXP_' + name + ':FINAL:2027-02-01')
    out['median'] = median_check(clusters, metric)
    out['bootstrap'] = boot(clusters, metric, out['seed'])
    cases_paired.append(out)
cases_paired.append({'name': 'zero_variance', 'metric': 'FOLLOWS', 'pairs': [{'a': 1.0, 'b': 3.0, 'raw_a': 1.0, 'raw_b': 3.0}] * 3,
                     'expect': paired([{'a': 1.0, 'b': 3.0}] * 3)})

dist = []
for df in [1, 2, 3, 5, 9, 13, 27, 60, 200]:
    for t in [-30.0, -6.5, -2.1, -0.7, 0.0, 0.3, 1.96, 4.2, 25.0]:
        dist.append({'kind': 'tcdf', 't': t, 'df': df, 'expect': float(st.t.cdf(t, df))})
    for p in [0.025, 0.1, 0.5, 0.9, 0.975]:
        dist.append({'kind': 'tq', 'p': p, 'df': df, 'expect': float(st.t.ppf(p, df))})
for a, b, x in [(0.5, 0.5, 0.3), (2.5, 0.5, 0.9), (13.5, 0.5, 0.05), (100, 0.5, 0.99), (1, 1, 0.4)]:
    dist.append({'kind': 'betainc', 'a': a, 'b': b, 'x': x, 'expect': float(sp.betainc(a, b, x))})
for k, n in [(0, 10), (5, 100), (50, 10000), (10000, 10000), (700, 1000)]:
    z = 1.959963984540054
    pr = k / n; den = 1 + z * z / n; c = (pr + z * z / (2 * n)) / den
    h = z * math.sqrt(pr * (1 - pr) / n + z * z / (4 * n * n)) / den
    dist.append({'kind': 'wilson', 'k': k, 'n': n, 'z': z, 'expect': [max(0.0, c - h), min(1.0, c + h)]})

rng_cases = []
for seed in [0, 1, 123456789, 4294967295, seed_of('EXP_A:FINAL:2027-02-01')]:
    nxt = mulberry32(seed)
    rng_cases.append({'seed': seed, 'u32': [nxt() for _ in range(8)]})
seed_cases = [{'text': s, 'seed': seed_of(s)} for s in ['EXP_A:FINAL:2027-02-01', 'EXP_A:INTERIM:2027-01-20', 'あ']]

json.dump({'generator': 'stats/make-vectors.py (numpy %s, scipy %s)' % (np.__version__, __import__('scipy').__version__),
           'post': cases_post + cases_post_extra, 'paired': cases_paired, 'dist': dist, 'rng': rng_cases, 'seeds': seed_cases},
          sys.stdout, ensure_ascii=False, indent=1)
sys.stdout.write('\n')
