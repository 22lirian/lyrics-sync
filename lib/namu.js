// 나무위키 번안(번역) 가사
// 나무위키는 본문을 브라우저에서 그리기 때문에 fetch로는 내용을 못 받음
// → 최소화된 숨김 창에서 문서를 열고, 렌더링된 텍스트를 읽은 뒤 닫는다
import { similarity, splitArtist, cleanTitle } from './lyrics.js';

const NAMU = 'https://namu.wiki';
const MIN_UNITS = 4;

// ===== 순수 함수 (테스트 가능) =====

/** 비교용: 괄호 유지, 공백/기호 제거 */
export function compact(s = '') {
  return String(s).normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

export function hangulRatio(s = '') {
  const letters = s.match(/\p{L}/gu) || [];
  if (!letters.length) return 0;
  const hangul = s.match(/[가-힣ㄱ-ㆎ]/g) || [];
  return hangul.length / letters.length;
}

const hasLetters = (s) => /\p{L}/u.test(s);
const isOrig = (s) => hasLetters(s) && hangulRatio(s) < 0.3;
const isKo = (s) => hangulRatio(s) >= 0.5;
const isJaZh = (s) => /[぀-ヿ一-鿿]/.test(s);

/**
 * 문서 텍스트 줄들 → [{ orig, tr, pron }]
 * 지원 형식
 *   원문 / 번역            (영어 등)
 *   원문 / 발음 / 번역     (일본어 등)
 * 문서 전체에서 이 패턴이 가장 길게 이어지는 구간을 가사로 본다.
 */
export function extractUnits(lines = [], { lrcLines = [], merge = false } = {}) {
  const segs = [];
  let cur = [];
  let u = null;
  let bare = 0; // 번역 없이 이어진 원문 수

  const close = () => {
    if (cur.length) segs.push(cur);
    cur = [];
    u = null;
    bare = 0;
  };

  for (const raw of lines) {
    const s = String(raw)
      .replace(/\[\d+\]/g, '') // 각주 표시 [1]
      .replace(/([\u4e00-\u9fff々〆ヶ])[(（][\u3040-\u309f\u30a0-\u30ffー・ ]+[)）]/g, '$1') // 한자 뒤 읽기 괄호 瞳孔(どうこう) → 瞳孔
      .replace(/\s+/g, ' ').trim();
    if (!s) continue;
    if (s.length > 150) { close(); continue; } // 문단(설명글)은 경계
    if (/^\d+(\.\d+)*\.\s/.test(s)) { close(); continue; } // 목차 제목 "2.1. 뮤직비디오"
    if (/^\[.*\]$/.test(s)) continue; // 나무위키 UI 텍스트 "[ 가사 보기 ]", "[편집]"

    if (isOrig(s)) {
      if (u && u.ko.length === 0) {
        bare++;
        if (bare > 2) { close(); bare = 0; }
      } else {
        bare = 0;
      }
      u = { orig: s, ko: [] };
      cur.push(u);
    } else if (isKo(s)) {
      if (u && u.ko.length < 2) u.ko.push(s);
      else close();
    }
    // 기호/숫자만 있는 줄(● ● ● 등)이나 섞인 제목 줄은 무시
  }
  close();

  // 원문 아래 한국어가 두 줄인 묶음이 대부분이면 "원문 / 발음 / 번역" 형식으로 봄
  // (일본어뿐 아니라 영어 가사도 한글 발음을 붙여 둔 문서가 많음. 예: 보카로 가사 위키의 영어 곡)
  const withKo = segs.flat().filter((x) => x.ko.length);
  const twoLineDoc = withKo.length >= MIN_UNITS && withKo.filter((x) => x.ko.length === 2).length / withKo.length >= 0.6;
  const toUnits = (seg) => {
    // 앞뒤의 번역 없는 원문(크레딧 등) 잘라내기
    let a = 0, b = seg.length - 1;
    while (a <= b && !seg[a].ko.length) a++;
    while (b >= a && !seg[b].ko.length) b--;
    return seg.slice(a, b + 1).map((x) => {
      if (x.ko.length === 2 && (isJaZh(x.orig) || twoLineDoc)) return { orig: x.orig, pron: x.ko[0], tr: x.ko[1] };
      return { orig: x.orig, pron: null, tr: x.ko.join(' ') };
    });
  };
  // 가사 목차 안이면 중간에 끊긴 조각(노래 담당 표기·주석 줄 등으로 끊김)도 다 이어 붙임
  if (merge) {
    const all = segs.filter((seg) => seg.some((x) => x.ko.length)).flatMap(toUnits);
    return all.length >= MIN_UNITS ? all : [];
  }
  const cands = segs.filter((seg) => seg.filter((x) => x.ko.length).length >= MIN_UNITS).map(toUnits);
  if (!cands.length) return [];
  // 싱크 가사가 있으면 그 가사와 가장 잘 맞는 구간 (문서 안 노래 목록 틀 같은 엉뚱한 구간 피하기)
  if (lrcLines.length && cands.length > 1) {
    let best = cands[0], bestCov = -1;
    for (const u of cands) {
      const cov = lyricCoverage(lrcLines, u);
      if (cov > bestCov || (cov === bestCov && u.length > best.length)) { best = u; bestCov = cov; }
    }
    return best;
  }
  // 없으면 원문/번역 짝이 가장 길게 이어진 구간
  return cands.reduce((a, b) => (b.length > a.length ? b : a));
}

/**
 * LRC 줄마다 번역 붙이기
 * 순서를 지키는 정렬(DP). 줄 나누는 단위가 달라도 되게
 *   LRC 1줄 ↔ 나무위키 1~3줄 (나무위키가 한 줄을 쪼갠 경우 → 번역을 이어 붙임)
 *   LRC 2줄 ↔ 나무위키 1줄   (LRC가 쪼갠 경우 → 첫 줄에 번역)
 * 점수 = 유사도 × 글자 수 (많이 맞춘 쪽이 유리)
 * 남은 줄(반복 후렴 생략 등)은 가장 비슷한 원문의 번역을 빌림
 */
export function alignTranslations(lrcLines = [], units = []) {
  const A = lrcLines.map((l) => compact(l.text));
  const B = units.map((u) => compact(u.orig));
  const n = A.length, m = B.length;
  if (!n || !m) return lrcLines.map((l) => ({ ...l, tr: l.tr || '' }));

  const MAX_K = 3;
  const joinB = (j, k) => B.slice(j, j + k).join('');
  const trOf = (j, k) => units.slice(j, j + k).map((u) => u.tr).filter(Boolean).join(' ');
  const gain = (a, b) => {
    if (a.length < 2 || b.length < 2) return 0;
    const s = similarity(a, b, true);
    return s >= 0.5 ? s * (a.length + b.length) / 2 : 0;
  };

  // dp[i][j] = A[0..i), B[0..j) 까지 최대 점수
  const W = m + 1;
  const dp = new Float64Array((n + 1) * W);
  const from = new Int32Array((n + 1) * W).fill(-1); // 이전 칸 index
  const kind = new Int8Array((n + 1) * W);            // 0=건너뜀, k>0: LRC1↔B k줄, -2: LRC2↔B1
  for (let i = 0; i <= n; i++) {
    for (let j = 0; j <= m; j++) {
      const idx = i * W + j;
      let best = -1, bf = -1, bk = 0;
      const tryFrom = (pi, pj, add, k) => {
        const v = dp[pi * W + pj] + add;
        if (v > best) { best = v; bf = pi * W + pj; bk = k; }
      };
      if (i === 0 && j === 0) { dp[idx] = 0; continue; }
      if (i > 0) tryFrom(i - 1, j, 0, 0);
      if (j > 0) tryFrom(i, j - 1, 0, 0);
      if (i > 0) {
        for (let k = 1; k <= MAX_K && j - k >= 0; k++) {
          const g = gain(A[i - 1], joinB(j - k, k));
          if (g > 0) tryFrom(i - 1, j - k, g, k);
        }
      }
      if (i > 1 && j > 0) {
        const g = gain(A[i - 2] + A[i - 1], B[j - 1]);
        if (g > 0) tryFrom(i - 2, j - 1, g, -2);
      }
      dp[idx] = best;
      from[idx] = bf;
      kind[idx] = bk;
    }
  }

  const tr = new Array(n).fill(null);
  for (let idx = n * W + m; idx > 0 && from[idx] >= 0; idx = from[idx]) {
    const i = Math.floor(idx / W), j = idx % W, k = kind[idx];
    if (k > 0) tr[i - 1] = trOf(j - k, k);
    else if (k === -2) { tr[i - 2] = units[j - 1].tr; tr[i - 1] = ''; }
  }

  // 정렬에서 빠진 줄 → 전체에서 가장 비슷한 원문(1~3줄 묶음)의 번역
  for (let i = 0; i < n; i++) {
    if (tr[i] !== null || A[i].length < 2) continue;
    let bs = 0.75, bt = '';
    for (let j = 0; j < m; j++) {
      for (let k = 1; k <= MAX_K && j + k <= m; k++) {
        const s = similarity(A[i], joinB(j, k));
        if (s >= bs) { bs = s; bt = trOf(j, k); }
      }
    }
    tr[i] = bt;
  }

  return lrcLines.map((l, i) => ({ ...l, tr: tr[i] || '' }));
}

/** 가사 본문이 이미 한국어면 번역 불필요 */
export function needsTranslation(rec) {
  const sample = (rec?.syncedLyrics || rec?.plainLyrics || '').replace(/\[[^\]]*\]/g, '').slice(0, 800);
  if (!sample.trim()) return false;
  return hangulRatio(sample) < 0.3;
}

/**
 * 검색 결과 요약에서 "원제 한국어제목" 패턴으로 원제 후보 뽑기
 * 예) "02 星屑ビーナス 별무리 비너스", "27740 星屑ビーナス (별무리 비너스)"
 * 반환: 빈도순 원제 후보 문자열 배열
 */
export function originalTitleCandidates(results, koTitle) {
  const kt = String(koTitle || '').normalize('NFKC').replace(/\s+/g, '');
  if (!kt) return [];
  const esc = (c) => c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pat = new RegExp(kt.split('').map(esc).join('\\s*'), 'g');
  const count = new Map();
  for (const r of results) {
    const sn = String(r.snippet || '').normalize('NFKC');
    for (const m of sn.matchAll(pat)) {
      const rawBefore = sn.slice(Math.max(0, m.index - 60), m.index);
      if (/[_\/:]$/.test(rawBefore)) continue; // 파일명·경로 (미키토P_사리시노하라.png)
      const before = rawBefore.replace(/[\s(（\[「『"']+$/, '');
      const mm = before.match(/([^\uAC00-\uD7A3\d.:·|,/]+)$/);
      if (!mm) continue;
      const c = mm[1]
        .replace(/^[\s)\]）」』"'-]+/, '')
        .replace(/^(jpe?g|png|svg|gif|webp)\s+/i, '')
        .replace(/#[^#]*#/g, ' ')
        .replace(/\s*[-–—:]+$/, '')
        .trim();
      if (!c || (c.match(/\p{L}/gu) || []).length < 2 || hangulRatio(c) >= 0.3) continue;
      if (/^(jpe?g|png|svg|gif|webp|mp3|mp4)$/i.test(c)) continue; // 파일 확장자 잡음
      count.set(c, (count.get(c) || 0) + 1);
    }
  }
  // 빈도 → 일본어/한자 포함 → 길이 순
  const cjk = (c) => Number(/[\u3040-\u30FF\u4E00-\u9FFF]/.test(c));
  // 나무위키 검색 요약은 한자 사이에 공백이 끼기도 함 ("春 愁 춘수") → 붙인 형태로 통일
  const joinCjk = (c) => c.replace(/([\u3040-\u30FF\u3400-\u9FFF])\s+(?=[\u3040-\u30FF\u3400-\u9FFF])/g, '$1');
  const merged = new Map();
  for (const [c, n] of count) {
    const j = joinCjk(c);
    merged.set(j, (merged.get(j) || 0) + n);
  }
  return [...merged.entries()]
    .sort((a, b) => b[1] - a[1] || cjk(b[0]) - cjk(a[0]) || b[0].length - a[0].length)
    .map(([c]) => c);
}

/** 곡 문서가 아닌 것: 하위 문서(가수/디스코그래피), 목록 문서 */
export function isListDoc(title = '') {
  return /\/|목록|디스코그래피|수록곡|노래방/.test(String(title));
}

/**
 * 문서에서 "가사" 목차 구간만 잘라내기 (예: "4. 가사" ~ 다음 같은/상위 단계 제목 전까지)
 * 목차 상자에도 같은 제목 줄이 있지만 그 구간은 비어 있어서 자연히 걸러짐
 */
export function lyricsSections(lines = []) {
  const head = (l) => /^(\d+(?:\.\d+)*)\.\s*(.{1,40})$/.exec(String(l).trim());
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const h = head(lines[i]);
    if (!h || !/가사/.test(h[2])) continue;
    const depth = h[1].split('.').length;
    let j = i + 1;
    for (; j < lines.length; j++) {
      const h2 = head(lines[j]);
      if (h2 && h2[1].split('.').length <= depth) break;
    }
    if (j - i > 4) out.push(lines.slice(i + 1, j));
  }
  return out;
}

/**
 * 문서에서 이 곡 부분만 잘라낸 후보들
 *  1) 제목에 곡 이름이 든 목차 (예: "2.1. 花になって")
 *  2) 본문에 곡 이름이 나오는 줄을 감싼 가장 안쪽 목차 (예: "2.1.1. OP1" 아래에 花になって 소개와 가사)
 * 각 후보는 다음 같은/상위 단계 목차 전까지. 목차 상자의 빈 구간은 제외
 */
export function songSections(lines = [], titles = []) {
  const keys = [...new Set(titles.filter(Boolean).map((t) => compact(String(t).replace(/\([^)]*\)\s*$/, ''))).filter((k) => k.length >= 2))];
  if (!keys.length) return [];
  const head = (l) => /^(\d+(?:\.\d+)*)\.\s*(.{1,80})$/.exec(String(l).trim());
  const heads = [];
  lines.forEach((l, i) => { const h = head(l); if (h) heads.push({ i, depth: h[1].split('.').length, text: h[2].trim() }); });
  const sectionAt = (hi) => {
    const h = heads[hi];
    let end = lines.length;
    for (let k = hi + 1; k < heads.length; k++) if (heads[k].depth <= h.depth) { end = heads[k].i; break; }
    return { heading: h.text, from: h.i, lines: lines.slice(h.i + 1, end) };
  };
  const out = [];
  const seen = new Set();
  const add = (sec) => { if (sec && sec.lines.length > 4 && !seen.has(sec.from)) { seen.add(sec.from); out.push(sec); } };
  heads.forEach((h, hi) => { if (keys.some((k) => compact(h.text).includes(k))) add(sectionAt(hi)); });
  lines.forEach((l, i) => {
    if (head(l) || !keys.some((k) => compact(l).includes(k))) return;
    let hi = -1;
    for (let k = heads.length - 1; k >= 0; k--) if (heads[k].i < i) { hi = k; break; }
    if (hi >= 0) add(sectionAt(hi));
  });
  return out;
}

/** 문서 줄 → 가사 units. "가사" 목차 구간을 먼저 보고, 없거나 못 찾으면 문서 전체 */
/**
 * 한국어 원곡 (번역이 없는 가사): 가사 목차 안의 한국어 줄을 그대로 원문으로
 * 번안은 없으니 tr은 비움 → LRC 가사의 번안으로는 안 맞고(일치율 0), 가사가 없는 곡의 가사로만 쓰임
 */
export function koreanOnlyUnits(lines = []) {
  const keep = [];
  let ko = 0, long = 0;
  for (const raw of lines) {
    const s = String(raw).replace(/\[\d+\]/g, '').replace(/\s+/g, ' ').trim();
    if (!s || /^\[.*\]$/.test(s) || /^\d+(\.\d+)*\.\s/.test(s) || !hasLetters(s)) continue;
    if (s.length > 80) { long++; continue; } // 설명 문단
    keep.push(s); // 한국어 곡 속 영어 가사 줄도 같이
    if (isKo(s)) ko++;
  }
  if (ko < 8 || ko / keep.length < 0.6 || long > keep.length / 4) return [];
  return keep.map((orig) => ({ orig, tr: '' }));
}

export function unitsFromDoc(lines = [], lrcLines = []) {
  const secs = lyricsSections(lines);
  if (secs.length) {
    const units = extractUnits(secs.flat(), { lrcLines, merge: true });
    if (units.length >= MIN_UNITS) return { units, where: '가사 목차' };
    const ko = koreanOnlyUnits(secs.flat());
    if (ko.length) return { units: ko, where: '가사 목차 (한국어 원곡)' };
  }
  return { units: extractUnits(lines, { lrcLines }), where: secs.length ? '문서 전체 (가사 목차에서 못 찾음)' : '문서 전체 (가사 목차 없음)' };
}

/** LRC 줄 중 나무위키 원문과 맞는 비율 (0~1) */
export function lyricCoverage(lrcLines = [], units = []) {
  const lines = lrcLines.filter((l) => l.text && l.text !== '♪');
  if (!lines.length || !units.length) return 0;
  return alignTranslations(lines, units).filter((l) => l.tr).length / lines.length;
}

/** 문서 제목 비교용: "제목(가수)" 꼬리 제거 */
export function baseTitle(t = '') {
  return compact(String(t).replace(/\([^)]*\)\s*$/, ''));
}

// ===== 페이지 안에서 실행되는 추출기 (창 방식에서 chrome.scripting으로 주입. iframe 방식은 namu-frame.js에 같은 코드) =====

async function namuPageExtract() {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const t0 = Date.now();
  let kind = null;
  while (Date.now() - t0 < 15000) {
    const txt = document.body?.innerText || '';
    const title = document.title || '';
    if (/just a moment|잠시만 기다리|attention required/i.test(title)) kind = 'challenge';
    else if (location.pathname.startsWith('/Search')) {
      if (/처리 시간|검색 결과가 없|찾는 문서가 없나요/.test(txt)) kind = 'search';
    } else if (/해당 문서를 찾을 수 없습니다/.test(txt)) kind = 'missing';
    else if (/최근 수정 시각/.test(txt)) kind = 'doc';
    if (kind && kind !== 'challenge') break;
    await sleep(300);
  }
  if (!kind) return { kind: 'timeout' };
  if (kind !== 'doc' && kind !== 'search') return { kind };

  await sleep(400);
  const root = document.querySelector('article') || document.body;

  if (kind === 'search') {
    const results = [];
    const seen = new Set();
    for (const a of root.querySelectorAll('a[href^="/w/"]')) {
      const text = a.innerText.trim();
      if (!text || text.includes('문서로 가기') || text.includes('\n')) continue;
      const href = a.getAttribute('href').split('#')[0];
      if (seen.has(href)) continue;
      seen.add(href);
      let p = a;
      for (let k = 0; k < 6 && p.parentElement; k++) {
        p = p.parentElement;
        if (p.innerText.length > text.length + 20) break;
      }
      let title = text;
      try { title = decodeURIComponent(href.slice(3)); } catch { /* 그대로 */ }
      results.push({ title, snippet: p.innerText.replace(text, '').trim().slice(0, 300) });
    }
    return { kind, results };
  }

  // 문서: 접힌 영역 펼치고, 후리가나(ruby) 제거 후 텍스트 수집
  document.querySelectorAll('details').forEach((d) => { d.open = true; });
  await sleep(500);
  document.querySelectorAll('rt, rp').forEach((e) => e.remove());

  // 화면에 그려지지 않는 곳(숨김 문서 안 iframe)에서는 innerText가 줄바꿈 없이 한 줄로 나옴
  // → HTML 구조(<br>, 블록 요소)로 직접 줄을 나눔
  const domLines = (node) => {
    const BLOCK = /^(ADDRESS|ARTICLE|ASIDE|BLOCKQUOTE|DD|DETAILS|DIV|DL|DT|FIELDSET|FIGCAPTION|FIGURE|FOOTER|FORM|H[1-6]|HEADER|HR|LI|MAIN|NAV|OL|P|PRE|SECTION|SUMMARY|TABLE|TBODY|THEAD|TFOOT|TR|TD|TH|UL)$/;
    const SKIP = /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|RT|RP|SVG|BUTTON)$/i;
    let out = '';
    const walk = (n) => {
      if (n.nodeType === 3) { out += n.nodeValue.replace(/\s+/g, ' '); return; }
      if (n.nodeType !== 1) return;
      const tag = n.tagName;
      if (SKIP.test(tag)) return;
      if (tag === 'BR') { out += '\n'; return; }
      const block = BLOCK.test(tag);
      if (block) out += '\n';
      for (const c of n.childNodes) walk(c);
      if (block) out += '\n';
    };
    walk(node);
    return out.split('\n').map((x) => x.trim()).filter(Boolean);
  };
  let lines = root.innerText.split('\n');
  if (lines.filter((x) => x.trim()).length < 20) lines = domLines(root);
  return {
    kind,
    title: document.title.replace(/\s*-\s*나무위키\s*$/, '').trim(),
    lines,
  };
}

// ===== 나무위키 페이지 열기 =====
// 1순위: 숨김 문서(offscreen) 안의 보이지 않는 iframe (창이 뜨지 않음)
//   - 나무위키의 X-Frame-Options 헤더를 "확장에서 띄운 iframe 요청"에 한해서만 제거 (declarativeNetRequest 세션 규칙)
//   - iframe 안에서는 content script(namu-frame.js)가 텍스트를 읽어서 메시지로 돌려줌
// 2순위: iframe 방식이 안 되는 환경이면 최소화된 창 (예전 방식)

export class NamuBlockedError extends Error {}
class FrameTimeout extends Error {}

const BLOCKED_MSG = '나무위키 보안 확인이 필요해요. 크롬에서 나무위키를 한 번 열어 주세요.';

// 나무위키 작업은 한 번에 하나만
let queue = Promise.resolve();
function exclusive(fn) {
  const run = queue.then(fn, fn);
  queue = run.catch(() => {});
  return run;
}

// --- iframe 방식 ---
let rulesReady = null;
function ensureFrameRules() {
  if (!rulesReady) {
    const action = {
      type: 'modifyHeaders',
      responseHeaders: [
        { header: 'x-frame-options', operation: 'remove' },
        { header: 'content-security-policy', operation: 'remove' },
      ],
    };
    rulesReady = chrome.declarativeNetRequest
      .updateSessionRules({
        removeRuleIds: [9001, 9002],
        addRules: [
          // 탭이 아닌 곳(확장의 숨김 문서)에서 띄운 나무위키 iframe만
          { id: 9001, priority: 1, action, condition: { requestDomains: ['namu.wiki'], resourceTypes: ['sub_frame'], tabIds: [chrome.tabs.TAB_ID_NONE] } },
          { id: 9002, priority: 1, action, condition: { requestDomains: ['namu.wiki'], resourceTypes: ['sub_frame'], initiatorDomains: [chrome.runtime.id] } },
        ],
      })
      .catch((e) => { rulesReady = null; throw e; });
  }
  return rulesReady;
}

const pending = new Map();
if (globalThis.chrome?.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === 'namu-frame' && pending.has(msg.reqId)) pending.get(msg.reqId)(msg.result);
  });
}

// 숨김 문서(offscreen)는 엔진(서비스 워커)이 만들고, 그 안에 나무위키 iframe을 띄움
async function ensureOffscreen() {
  const ctx = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (ctx.length) return;
  try {
    await chrome.offscreen.createDocument({
      url: 'offscreen.html',
      reasons: ['IFRAME_SCRIPTING'],
      justification: '나무위키 번안 가사를 보이지 않는 iframe에서 읽기',
    });
  } catch (e) {
    if (!/single offscreen|already/i.test(String(e?.message))) throw e;
  }
}

async function openInFrame(url, timeout = 25000) {
  await ensureFrameRules();
  await ensureOffscreen();
  const reqId = `sslv-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(reqId); reject(new FrameTimeout('iframe 응답 없음')); }, timeout);
      pending.set(reqId, (r) => { clearTimeout(timer); pending.delete(reqId); resolve(r); });
      chrome.runtime.sendMessage({ type: 'offscreen-open', reqId, url }).catch(() => {});
    });
  } finally {
    chrome.runtime.sendMessage({ type: 'offscreen-close', reqId }).catch(() => {});
  }
}

// --- 창 방식 (예비) ---
function waitTabComplete(tabId, timeout = 20000) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpd);
      resolve();
    };
    const onUpd = (id, info) => { if (id === tabId && info.status === 'complete') done(); };
    const timer = setTimeout(done, timeout);
    chrome.tabs.onUpdated.addListener(onUpd);
    chrome.tabs.get(tabId).then((t) => { if (t.status === 'complete') done(); }).catch(done);
  });
}

// --- 공통: 한 번의 조회 동안 쓰는 세션 ---
let frameWorks = null; // null=모름, true=됨, false=안 됨(창 방식 사용)

// ===== 번안 찾기 기록 (패널에 표시해서 원인 확인용) =====
export const namuLog = [];
export function logNamu(text) {
  const t = new Date();
  namuLog.push(`${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}:${String(t.getSeconds()).padStart(2, '0')} ${text}`);
  if (namuLog.length > 30) namuLog.splice(0, namuLog.length - 30);
  for (const fn of logListeners) { try { fn(); } catch { /* 무시 */ } }
}
const logListeners = new Set();
export const onNamuLog = (fn) => logListeners.add(fn);

const READ_OK = new Set(['doc', 'search', 'missing']); // 페이지를 제대로 읽은 결과

async function withNamu(fn) {
  const short = (url) => decodeURIComponent(url.replace(NAMU, '')).slice(0, 60);
  const open = async (url) => {
    let r = null;
    if (frameWorks !== false) {
      try {
        r = await openInFrame(url);
        if (READ_OK.has(r.kind)) {
          frameWorks = true;
        } else if (frameWorks !== true) {
          // iframe 안에서 나무위키가 본문을 안 그림(시간 초과 등) → 이번 실행 동안 나무위키는 건너뜀 (창은 안 띄움)
          logNamu(`iframe으로 못 읽음(${r.kind}) · 이번 실행 동안 나무위키는 건너뜀`);
          frameWorks = false;
          r = null;
        }
      } catch (e) {
        if (!(e instanceof FrameTimeout) || frameWorks === true) {
          logNamu(`iframe 오류: ${e.message}`);
          throw e;
        }
        logNamu('iframe 응답 없음 · 이번 실행 동안 나무위키는 건너뜀');
        frameWorks = false;
      }
    }
    const how = r ? 'iframe' : '건너뜀';
    if (!r) r = { kind: 'noframe' }; // 창을 띄우는 방식은 쓰지 않음 (원문·iframe 둘 다 안 되면 이 페이지는 포기)
    logNamu(`${how} ${short(url)} → ${r.kind}${r.kind === 'doc' ? ` (${r.title})` : ''}`);
    if (r.kind === 'challenge') throw new NamuBlockedError(BLOCKED_MSG);
    return r;
  };
  return fn(open);
}

/**
 * 나무위키에서 번안 가사 찾기
 * 엉뚱한 문서(앨범, 가수, 캐릭터 문서 등)의 가사를 붙이지 않도록
 * "문서 제목 = 곡 제목" + "문서에 가수 이름" + "원문/번역 4줄 이상" 을 모두 만족할 때만 채택
 * @param {object} p
 *   koTitle    송스튜디오 제목 (한국어 번역 제목일 수 있음)
 *   artist     송스튜디오 가수 표기
 *   trackName  LRCLIB 원제 (알면)
 *   artistName LRCLIB 가수 (알면)
 * @returns {Promise<{ title, units, text } | null>}  text: 문서 전체(compact, 가수 확인용)
 */
export function lookupNamu({ koTitle, artist, trackName, artistName, directTitles = [], onlyDirect = false, lrcLines = [], exclude = [], stage = 'all' }) {
  const excluded = new Set(exclude.map(baseTitle));
  const MIN_COVERAGE = 0.35; // 실제 가사와 이만큼은 맞아야 번안으로 인정
  const artistVariants = [...splitArtist(artist || ''), artistName].filter(Boolean);
  const av = [...new Set(artistVariants.map(compact).filter((x) => x.length >= 2))];
  // 문서 제목·검색어에 쓸 가수 이름: "/" 없는 짧은 이름 (예: Kenshi Yonezu(켄시 요네즈/米津 玄師) → 켄시 요네즈, 米津 玄師, Kenshi Yonezu)
  const cleanArtists = [...new Set(artistVariants.filter((a) => a && !/[\/,&]/.test(a)))];
  const a0 = cleanArtists[0] || artistVariants[0] || '';

  const kt = cleanTitle(koTitle);
  // 이 제목들로 끝나는 리다이렉트는 같은 곡으로 인정
  const okTitles = new Set([kt, trackName, ...directTitles].filter(Boolean).map(baseTitle));

  return exclusive(() => withNamu(async (open) => {
    logNamu(`[찾기] ${koTitle} / ${artist}${trackName ? ` · 원제 ${trackName}` : ''}${directTitles.length ? ` · 검색결과 문서 ${directTitles.join(', ')}` : ''}`);
    const tried = new Set();

    const tryDoc = async (title) => {
      if (!title || tried.has(title)) return null;
      tried.add(title);
      if (isListDoc(title) || excluded.has(baseTitle(title))) {
        logNamu(`  - 건너뜀: ${title} (${excluded.has(baseTitle(title)) ? '이전에 안 맞았던 문서' : '목록/하위 문서'})`);
        return null;
      }
      const r = await open(`${NAMU}/w/${encodeURIComponent(title)}`);
      if (r.kind !== 'doc') return null;
      // 나무위키 리다이렉트("삼문소설에서 넘어옴" → 三文小説)는 나무위키가 정한 같은 문서라 인정
      const redirected = r.lines.slice(0, 80).some((l) => compact(l) === `${compact(title)}에서넘어옴`);
      let docLines = r.lines;
      let part = '';
      if (excluded.has(baseTitle(r.title))) {
        logNamu(`  ✗ 이전에 안 맞았던 문서 (${r.title})`);
        return null;
      }
      if (isListDoc(r.title)) {
        // 곡 제목이 "작품/음악" 같은 하위 문서의 한 목차로 넘어가는 경우 (예: 花になって → 약사의 혼잣말/애니메이션/음악)
        // → 그 문서에서 곡 제목이 들어간 목차만 잘라서 봄
        const secs = redirected ? songSections(r.lines, [title, trackName, kt]) : [];
        if (!secs.length) {
          logNamu(`  ✗ 곡 문서가 아님 (${r.title}${redirected ? ' · 곡 이름이 나오는 목차를 못 찾음' : ''})`);
          return null;
        }
        // 후보 목차 중 가사가 가장 잘 맞는 곳
        let pick = secs[0], pickCov = -1;
        for (const sec of secs) {
          const u = unitsFromDoc(sec.lines, lrcLines).units;
          const cov = u.length >= MIN_UNITS ? (lrcLines.length ? lyricCoverage(lrcLines, u) : u.length / 1000) : -1;
          if (cov > pickCov) { pick = sec; pickCov = cov; }
        }
        docLines = pick.lines;
        part = ` · ${r.title} 안 "${pick.heading}" 목차`;
      } else {
        const got = baseTitle(r.title);
        if (!redirected && !got.startsWith(baseTitle(title)) && !okTitles.has(got)) {
          logNamu(`  ✗ 다른 문서로 넘어감 (${r.title})`);
          return null;
        }
      }
      const unitsRes = unitsFromDoc(docLines, lrcLines);
      const units = unitsRes.units;
      const where = unitsRes.where + part;
      if (units.length < MIN_UNITS) {
        logNamu(`  ✗ 원문/번역 줄을 못 찾음 (${units.length}줄, 본문 ${r.lines.length}줄)`);
        return null;
      }
      const text = compact(r.lines.join(' '));
      // 프리셋/주소로 지정한 문서(onlyDirect)는 사람이 고른 것이라 가수 이름 확인 생략 (노래책 표기와 문서 표기가 다를 수 있음)
      if (!onlyDirect && !av.some((a) => text.includes(a))) {
        logNamu(`  ✗ 문서에 가수 이름 없음 (${artistVariants.join(', ')})`);
        return null;
      }
      if (lrcLines.length) {
        const cov = lyricCoverage(lrcLines, units);
        if (cov < MIN_COVERAGE) {
          const firstLrc = (lrcLines.find((l) => l.text && l.text !== '♪') || {}).text || '';
          logNamu(`  ✗ 가사 내용이 안 맞음 (${Math.round(cov * 100)}%) · ${where} ${units.length}줄 "${String(units[0]?.orig || '').slice(0, 24)}" / 싱크 가사 "${firstLrc.slice(0, 24)}"`);
          return null;
        }
        logNamu(`  ✓ 번안 ${units.length}줄 · 가사 ${Math.round(cov * 100)}% 일치 · ${where}`);
      } else {
        logNamu(`  ✓ 번안 ${units.length}줄`);
      }
      // 하위 문서 목차에서 찾았으면, 다음에도 같은 경로로 오도록 넘어온 제목(예: 花になって)을 기록
      return { title: part ? title : r.title, units, text, origTitle: part ? title : originalTitleOf(r.title, r.lines) };
    };
    // 동명곡은 나무위키에서 "제목(가수)" 문서로 갈라져 있음
    const tryTitle = async (t) => {
      const hit = await tryDoc(t);
      if (hit) return hit;
      for (const a of [...new Set([artistName, ...cleanArtists].filter((x) => x && !/[\/,&]/.test(x)))].slice(0, 3)) {
        const h = await tryDoc(`${t}(${a})`);
        if (h) return h;
      }
      return null;
    };

    // stage: 'docs' = 제목으로 문서만 열어 봄 / 'search' = 나무위키 검색만 / 'all' = 둘 다
    if (stage === 'search') return searchStage();
    // 0) 검색엔진이 알려준 나무위키 문서 주소
    for (const t of directTitles.slice(0, 3)) {
      const hit = await tryDoc(t);
      if (hit) return hit;
    }
    if (onlyDirect) return null;

    // 1) 원제(LRCLIB)를 알면 그 제목의 문서
    if (trackName) {
      const hit = await tryTitle(trackName);
      if (hit) return hit;
    }
    // 2) 송스튜디오 제목 그대로 (영어 제목, 또는 나무위키가 한국어 제목으로 만든 문서 예: 사리시노하라)
    if (kt) {
      const hit = await tryTitle(kt);
      if (hit) return hit;
    }
    if (stage === 'docs') return null;
    return searchStage();

    // 3) 검색
    async function searchStage() {
    // "제목 가수"로 먼저, 못 찾으면 제목만으로 한 번 더
    // (가수 이름 표기가 문서와 다르면 검색 결과에 안 나옴. 예: "사랑하고 있는거야 나츠시로 타카아키" → 문서는 "사랑하고 있는 거야")
    const queries = [...new Set([`${kt} ${a0}`.trim(), kt].filter(Boolean))];
    for (const q of queries) {
      const hit = await searchOnce(q);
      if (hit) return hit;
    }
    return null;
    }

    async function searchOnce(q) {
    logNamu(`[나무위키 검색] ${q}`);
    const s = await open(`${NAMU}/Search?q=${encodeURIComponent(q)}`);
    if (s.kind === 'search') {
      // 3-1) "제목(곡)", "제목(VOCALOID 오리지널 곡)" 처럼 꼬리표 붙은 같은 제목 문서
      for (const r of s.results.filter((x) => baseTitle(x.title) === baseTitle(kt)).slice(0, 3)) {
        const hit = await tryDoc(r.title);
        if (hit) return hit;
      }
      // 3-2) 요약 앞부분에 한국어 제목이 나오는 원어 제목 문서 (예: 春愁 — "春 愁 춘수 | Shunshu ...")
      const ktc = compact(kt);
      const direct = s.results.filter((r) =>
        hangulRatio(r.title) < 0.3 && !/[/:]/.test(r.title) && ktc && compact(r.snippet.slice(0, 200)).includes(ktc));
      for (const r of direct.slice(0, 3)) {
        const hit = await tryDoc(r.title);
        if (hit) return hit;
      }
      // 3-3) 요약의 "원제 한국어제목" 패턴에서 원제 뽑아서 그 제목의 문서
      const isArtistName = (c) => { const cc = compact(c); return av.some((a) => cc === a || cc.includes(a) || a.includes(cc)); };
      for (const c of originalTitleCandidates(s.results, kt).filter((c) => !isArtistName(c)).slice(0, 3)) {
        const hit = await tryTitle(c);
        if (hit) return hit;
      }
    }
    return null;
    }
  }));
}

/**
 * 문서의 원제
 * 문서 제목이 원어면 그대로, 한국어면(사리시노하라) 본문 앞부분의 "サリシノハラ (사리시노하라)" 패턴에서 뽑음
 */
export function originalTitleOf(docTitle, lines = []) {
  const t = String(docTitle).replace(/\([^)]*\)\s*$/, '').trim();
  if (hangulRatio(t) < 0.3) return t;
  const head = lines.slice(0, 200).join(' ');
  return originalTitleCandidates([{ snippet: head }], t)[0] || t;
}

/**
 * 사용자가 주소로 지정한 나무위키 문서 읽기 (제목·가수 검사 없이, 원문/번역만 확인)
 * @returns {Promise<{ title, units, text, origTitle, source:'namu' } | null>}
 */
export function readNamuPage(title) {
  return exclusive(() => withNamu(async (open) => {
    logNamu(`[주소로 지정] 나무위키 ${title}`);
    const r = await open(`${NAMU}/w/${encodeURIComponent(title)}`);
    if (r.kind !== 'doc') { logNamu(`  ✗ 문서를 못 열었어요 (${r.kind})`); return null; }
    const { units, where } = unitsFromDoc(r.lines);
    if (units.length < MIN_UNITS) { logNamu(`  ✗ 원문/번역 줄을 못 찾음 (${units.length}줄 · ${where})`); return null; }
    logNamu(`  ✓ 가사 ${units.length}줄`);
    return { title: r.title, units, text: compact(r.lines.join(' ')), origTitle: originalTitleOf(r.title, r.lines), source: 'namu' };
  }));
}

// ===== 검색창 → 나무위키 검색 연동 (설정에서 끌 수 있음) =====
const NS_SKIP = /^(분류|틀|파일|나무위키|사용자|특수기능):/;

/** 나무위키 검색 결과 → 곡 문서 후보 정렬 (순수 함수) */
export function rankNamuDocs(results = [], q = '', max = 5) {
  const cq = compact(q);
  const seen = new Set();
  const out = [];
  for (const r of results) {
    const t = String(r.title || '').trim();
    if (!t || NS_SKIP.test(t) || isListDoc(t) || seen.has(t)) continue;
    seen.add(t);
    const bt = compact(baseTitle(t));
    const sn = compact(r.snippet || '');
    let score = similarity(baseTitle(t), q);
    if (bt === cq) score += 3;
    else if (bt.includes(cq) || cq.includes(bt)) score += 1;
    if (sn.includes(cq)) score += 0.5;
    if (/노래|곡|가사|싱글|앨범|보컬로이드|vocaloid/i.test(`${t} ${r.snippet || ''}`)) score += 0.3;
    if (/동음이의어/.test(t)) score -= 1;
    out.push({ title: t, snippet: String(r.snippet || '').slice(0, 120), score });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, max).map(({ title, snippet }) => ({ title, snippet }));
}

/**
 * 검색어로 나무위키 검색 → { docs:[{title,snippet}], origTitles:[] }
 * 바로 문서로 넘어가면 그 문서 하나
 */
export function namuSearchSongs(q, max = 5) {
  return exclusive(() => withNamu(async (open) => {
    logNamu(`[검색창 연동] 나무위키 검색 ${q}`);
    const r = await open(`${NAMU}/Search?q=${encodeURIComponent(q)}`);
    if (r.kind === 'doc') {
      return { docs: [{ title: r.title, snippet: '' }], origTitles: [originalTitleOf(r.title, r.lines)].filter((t) => t && hangulRatio(t) < 0.3) };
    }
    if (r.kind !== 'search') return { docs: [], origTitles: [], error: r.kind };
    return {
      docs: rankNamuDocs(r.results, q, max),
      origTitles: originalTitleCandidates(r.results, q).slice(0, 2),
    };
  }));
}
