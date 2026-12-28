// 가상인허가센터 데이터 동기화 (GitHub Actions에서 주 1회 실행)
// 사용: node permit-center/scripts/sync.mjs   (환경변수 LAW_OC: 국가법령정보 OPEN API 인증값, 없으면 'test')
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { watchLaws } from './law-watch.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(here, '..', 'data');
new Function(fs.readFileSync(path.join(here, 'sync-core.js'), 'utf8'))();
const C = globalThis.SyncCore;

const BASE = 'https://www.law.go.kr';
const OC = process.env.LAW_OC || 'test';
const sleep = ms => new Promise(r => setTimeout(r, ms));
let stopAt = 0; // (12/28) 조례를 받는 마감 시각 — 넘으면 더 기다리지 않고 지난 자료를 쓴다
async function req(url, kind) {
  let last;
  for (let i = 0; i < 5; i++) {
    if (stopAt && Date.now() > stopAt) throw last || new Error('시간 초과');
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'permit-center-sync/1.0' }, signal: AbortSignal.timeout(60000) }); // (12/21) 응답이 멈춰도 1분이면 다시 시도
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return kind === 'json' ? JSON.parse(await r.text()) : new Uint8Array(await r.arrayBuffer());
    } catch (e) { last = e; await sleep(1500 * (i + 1)); }
  }
  throw last;
}
const env = {
  getJSON: (p, params) => req(BASE + p + '?' + new URLSearchParams({ OC, ...params }), 'json'),
  getBytes: u => req(BASE + u.replace(/^https?:\/\/(www\.)?law\.go\.kr/, ''), 'bytes'),
  inflateRaw: async d => new Uint8Array(zlib.inflateRawSync(Buffer.from(d), { finishFlush: zlib.constants.Z_SYNC_FLUSH })),
  sleep, log: (...a) => console.log(...a)
};
const readJSON = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(DATA, f), 'utf8')); } catch { return d; } };
const writeJSON = (f, o) => { fs.mkdirSync(path.dirname(path.join(DATA, f)), { recursive: true }); fs.writeFileSync(path.join(DATA, f), JSON.stringify(o)); };

const startAt = Date.now();
const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const prevMeta = readJSON('meta.json', { laws: {}, changes: [] });

// 1) 국가 법령
console.log('== 국가 법령');
const N = await C.buildNational(env);
// (12/21) 받다 실패한 법령은 지난번 값을 이어받는다 — 날짜가 비면 다음 날 개정 감지가 빠지고, 근거 원문·주차 기준이 그날 비어 버림
const prevNat = readJSON('national.json', { laws: {}, evidence: {}, parkNat: {} });
for (const [name, v] of Object.entries(N.laws)) if ((v.error || v.missing) && prevMeta.laws?.[name]?.date) { console.log('법령 받기 실패 → 지난 값 유지:', name, v.error || 'missing'); N.laws[name] = prevMeta.laws[name]; }
for (const [id, e] of Object.entries(prevNat.evidence || {})) if (!N.evidence[id] || !N.evidence[id].text) N.evidence[id] = e;
if (!Object.keys(N.parkNat || {}).length && Object.keys(prevNat.parkNat || {}).length) N.parkNat = prevNat.parkNat;
const changes = [...(prevMeta.changes || [])];
for (const [name, v] of Object.entries(N.laws)) {
  const old = prevMeta.laws?.[name];
  if (old && v.date && old.date && old.date !== v.date) changes.unshift({ date: today, type: 'law', name, from: old.date, to: v.date, kind: v.kind || '', reviews: v.reviews || [] });
}
const failedChecks = N.checks.filter(c => !c.ok);
writeJSON('national.json', { updated: today, laws: N.laws, evidence: N.evidence, checks: N.checks, parkNat: N.parkNat });

// 2) 지자체 조례
console.log('== 지자체 조례');
stopAt = startAt + 40 * 60e3; // 작업 제한이 60분이라 40분에 멈추고 뒤처리
const regions = await C.buildLocal(env, { deadline: stopAt });
stopAt = Date.now() + 8 * 60e3; // 뒤의 조문 감시 몫
const prevIdx = readJSON('regions.json', { regions: {} });
// (12/21) 지자체 하나를 받다 오류가 나거나, 지난번에 읽었던 건폐율·용적률·주차표가 이번에 비면 지난번 자료를 그대로 쓴다 (먼저 다 읽어 둠 — 번호가 바뀌어 덮이기 전에)
const prevR = {};
for (const [org, o] of Object.entries(prevIdx.regions || {})) { const r = readJSON('r/' + o.id + '.json', null); if (r) prevR[org] = r; }
let kept = 0;
for (const [org, R] of Object.entries(regions)) {
  const P = prevR[org]; if (!P) continue;
  const lostPlan = P.plan && Object.keys(P.plan.bcr || {}).length && !(R.plan && Object.keys(R.plan.bcr || {}).length);
  const lostPark = P.park && Object.keys(P.park.units || {}).length && !(R.park && Object.keys(R.park.units || {}).length);
  if (R.error || lostPlan || lostPark) { console.log('지난 자료 유지:', org, R.error || (lostPlan ? '건폐율·용적률 빔' : '주차표 빔')); regions[org] = Object.assign({}, P, { kept: today }); kept++; }
}
const index = {};
let i = 0;
for (const [org, R] of Object.entries(regions)) {
  const id = 'r' + String(++i).padStart(3, '0');
  const srcDates = ['plan', 'bld', 'scape', 'park'].map(k => R[k]?.src ? R[k].src.name + '@' + R[k].src.date : '').join('|');
  const old = prevIdx.regions?.[org];
  if (old && old.srcDates && old.srcDates !== srcDates) changes.unshift({ date: today, type: 'ordin', name: org, from: old.srcDates, to: srcDates });
  index[org] = {
    id, sido: R.sido, sgg: R.sgg, parent: R.parent, metroGu: !!R.metroGu, srcDates,
    bcr: R.plan?.bcr || {}, far: R.plan?.far || {},
    scapeTiers: R.bld?.scapeTiers || [], park: R.park?.units || {}, parkZone: R.park?.byZone || undefined, disabledPct: R.park?.disabledPct ?? null,
    next: (n => n.length ? n : undefined)(['plan', 'bld', 'scape', 'park'].map(k => R[k]?.src?.next).filter(Boolean).filter((x, i, a) => a.findIndex(y => y.name === x.name) === i)),
    has: { plan: !!R.plan, bld: !!R.bld?.scapeText, scape: !!R.scape?.bldText, park: !!(R.park && Object.keys(R.park.units || {}).length) }
  };
  writeJSON('r/' + id + '.json', R);
}
writeJSON('regions.json', { updated: today, count: Object.keys(index).length, regions: index });

const stat = k => Object.values(index).filter(x => x.has[k]).length;
const meta = { updated: today, laws: N.laws, changes: changes.slice(0, 200), failedChecks, kept, coverage: { regions: Object.keys(index).length, plan: stat('plan'), landscapeRule: stat('bld'), scapeOrdin: stat('scape'), parking: stat('park') } };
writeJSON('meta.json', meta);
console.log('coverage', meta.coverage);

// 2.5) 업무 프로세스 기준 조문 감시 (law-watch.json → data/law-changes.json)
console.log('== 조문 감시');
let LW = { changes: [], errors: [], count: 0 };
try { LW = await watchLaws(env, readJSON, writeJSON, today); console.log('조문', LW.count, '건, 바뀜', LW.changes.length, '건', LW.errors.length ? '오류 ' + LW.errors.length : ''); } catch (e) { console.log('조문 감시 실패', e.message); }

// 3) 이슈 본문 (변경 감지 시)
const newChanges = changes.filter(c => c.date === today);
if (newChanges.length || failedChecks.length || LW.changes.length) {
  const body = ['## 가상인허가센터 기준 변경 감지 (' + today + ')', '',
    ...newChanges.map(c => c.type === 'law' ? '- **' + c.name + '** 시행일 ' + c.from + ' → ' + c.to + ' (' + c.kind + ') — 영향: ' + c.reviews.join(', ') : '- 조례 개정: **' + c.name + '**'),
    ...(failedChecks.length ? ['', '### 자동 검증값 불일치 (rules.js 기준값 재확인 필요)', ...failedChecks.map(c => '- ' + c.law + ' [' + c.id + '] 기대값 ' + c.expected + ' / 원문 ' + c.found)] : []),
    ...(LW.changes.length ? ['', '### 업무 프로세스 기준 조문이 바뀜 (law-basis.js 값 원문 대조 필요)', ...LW.changes.map(c => '- **' + c.law + ' ' + (/^별표/.test(c.art) ? c.art : '제' + c.art + '조') + '** 시행 ' + (c.from.date || '?') + ' → ' + (c.to.date || '?') + (c.keys.length ? ' — 기준값: ' + c.keys.join(', ') : ''))] : []),
    '', '조례 수치(건폐율·용적률·주차·조경)는 이미 자동 반영되었습니다. 법령 개정은 판정 로직(rules.js)과 업무 프로세스 law-basis.js 검토가 필요합니다.'];
  fs.writeFileSync(path.join(DATA, '..', 'scripts', 'issue.md'), body.join('\n'));
  console.log('ISSUE');
}
