// 보카로 가사 위키 (vocaro.wikidot.com) — 나무위키에 번안이 없을 때 예비 소스
// 서버에서 HTML을 다 그려 주는 사이트라 iframe 없이 fetch로 바로 읽음
// 주소가 로마자(/sarishinohara)라서, 한국어 제목의 첫 자음 색인 페이지(/allsongs-h7 등)에서 주소를 찾음
import { extractUnits, compact, hangulRatio, lyricCoverage, logNamu } from './namu.js';
import { similarity, splitArtist, cleanTitle } from './lyrics.js';
import { getKakaoKey, daumWebSearch } from './websearch.js';

const BASE = 'https://vocaro.wikidot.com';
const INDEX_TTL = 3 * 24 * 3600 * 1000; // 색인 캐시 3일
const MIN_COVERAGE = 0.35;

// ===== 순수 함수 =====

const CHOSEONG_PAGE = {
  // 초성 index(0~18) → 색인 페이지 번호 (쌍자음은 기본 자음 페이지)
  0: 1, 1: 1, 2: 2, 3: 3, 4: 3, 5: 4, 6: 5, 7: 6, 8: 6, 9: 7, 10: 7,
  11: 8, 12: 9, 13: 9, 14: 10, 15: 11, 16: 12, 17: 13, 18: 14,
};

/** 제목 첫 글자로 색인 페이지 경로 */
export function indexPathFor(title = '') {
  const ch = String(title).normalize('NFKC').trim().charAt(0);
  if (!ch) return null;
  const code = ch.charCodeAt(0);
  if (code >= 0xac00 && code <= 0xd7a3) {
    const cho = Math.floor((code - 0xac00) / 588);
    return `/allsongs-h${CHOSEONG_PAGE[cho]}`;
  }
  if (/[a-z]/i.test(ch)) return `/allsongs-${ch.toLowerCase()}`;
  if (/[0-9]/.test(ch)) return '/allsongs-num';
  return '/allsongs-symbols';
}

const decode = (s) =>
  s.replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, '&');

/** 본문(#page-content) HTML만 잘라내기 */
export function pageContent(html = '') {
  const at = html.indexOf('id="page-content"');
  if (at < 0) return '';
  const a = html.indexOf('>', at) + 1; // 여는 태그 다음부터
  const ends = ['id="page-tags"', 'class="page-tags"', 'id="page-info"', 'id="page-options-bottom"']
    .map((m) => html.indexOf(m, a))
    .filter((i) => i > a)
    .map((i) => html.lastIndexOf('<', i)); // 끝 표시가 들어 있는 태그 시작 전까지
  return html.slice(a, ends.length ? Math.min(...ends) : undefined);
}

/** 페이지 전체 글자 (가수 이름 확인용, 정보 표 포함) */
function plainText(html = '') {
  return decode(html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, '').replace(/<[^>]+>/g, ' '));
}

/** HTML → 텍스트 줄 (DOM 없이: 서비스 워커에서 동작) */
export function htmlToLines(html = '') {
  return decode(
    html
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
      .replace(/<table[^>]*class="[^"]*info-table[\s\S]*?<\/table>/gi, '\n') // 곡 정보 표(제목·작곡가)는 가사가 아님
      .replace(/<rt>[\s\S]*?<\/rt>|<rp>[\s\S]*?<\/rp>/gi, '')
      .replace(/<span[^>]*class="rt"[^>]*>[^<]*<\/span>/gi, '') // 후리가나 (UtaTen 등)
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|tr|td|th|li|h\d|table|tbody|thead)>/gi, '\n')
      .replace(/<[^>]+>/g, '')
  )
    .split('\n')
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
}

/** 색인 페이지에서 [제목, 주소] 목록 */
export function parseIndex(html = '') {
  const body = pageContent(html);
  const out = [];
  for (const m of body.matchAll(/<a[^>]+href="(\/[^"#?:]+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
    const href = m[1];
    if (href.startsWith('/allsongs')) continue;
    const text = decode(m[2].replace(/<[^>]+>/g, '')).trim();
    if (text) out.push([text, href]);
  }
  return out;
}

/** 옆 메뉴의 "최근 번역된 가사" 목록 (색인에 아직 안 올라간 새 곡) */
export function parseRecent(html = '') {
  const out = [];
  for (const t of html.matchAll(/<table[^>]*recent-translation[^>]*>([\s\S]*?)<\/table>/gi)) {
    for (const m of t[1].matchAll(/<a[^>]+href="(\/[^"#?:]+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
      const text = decode(m[2].replace(/<[^>]+>/g, '')).trim();
      if (text) out.push([text, m[1]]);
    }
  }
  return out;
}

/** 곡 페이지의 원제 (정보 표 첫 칸, 예: サリシノハラ) */
export function originalTitleFrom(html = '') {
  const m = html.match(/class="info-table[^"]*"[\s\S]*?<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/i);
  const t = m ? decode(m[1].replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim() : '';
  return t && hangulRatio(t) < 0.3 ? t : '';
}

/** 색인에서 제목이 맞는 곡 (정확히 같은 것 우선, 그다음 비슷한 것) */
export function matchIndex(entries, title) {
  const kt = compact(cleanTitle(title) || title);
  if (!kt) return [];
  const scored = entries
    .map(([t, href]) => {
      const c = compact(t.replace(/\([^)]*\)\s*$/, ''));
      const s = c === kt ? 1 : similarity(c, kt, true);
      return { title: t, href, s };
    })
    .filter((x) => x.s >= 0.85)
    .sort((a, b) => b.s - a.s);
  return scored.slice(0, 3);
}

// ===== 네트워크 =====

async function getIndex(path) {
  const key = `vocaroIdx:${path}`;
  const cached = (await chrome.storage.local.get(key))[key];
  if (cached && Date.now() - cached.at < INDEX_TTL) return cached.entries;
  const r = await fetch(`${BASE}${path}`);
  if (!r.ok) throw new Error(`보카로 가사 위키 색인 ${r.status}`);
  const html = await r.text();
  const entries = [...parseIndex(html), ...parseRecent(html)];
  await chrome.storage.local.set({ [key]: { at: Date.now(), entries } });
  return entries;
}

/**
 * 보카로 가사 위키에서 번안 찾기
 * 채택 조건: 원문/번역 4줄 이상 + (가사가 있으면) 실제 가사와 35% 이상 일치, 없으면 가수 이름이 페이지에 있음
 * @returns {Promise<{ title, units, text, origTitle, source:'vocaro' } | null>}
 */
export async function lookupVocaro({ koTitle, artist, artistName, lrcLines = [] }) {
  const titles = [...new Set([koTitle, cleanTitle(koTitle)].filter(Boolean))];
  const av = [...new Set([...splitArtist(artist || ''), artistName].filter(Boolean).map(compact).filter((x) => x.length >= 2))];
  logNamu(`[보카로 가사 위키] ${koTitle} / ${artist}`);

  const tryPage = async (h) => {
    let html;
    try {
      const r = await fetch(`${BASE}${h.href}`);
      if (!r.ok) { logNamu(`  ✗ ${h.href} → ${r.status}`); return null; }
      html = await r.text();
    } catch (e) {
      logNamu(`  ✗ ${h.href} 오류: ${e.message}`);
      return null;
    }
    const body = pageContent(html);
    const lines = htmlToLines(body);
    const units = extractUnits(lines);
    const name = h.title || h.href;
    if (units.length < 4) { logNamu(`  ✗ ${name}: 원문/번역 줄을 못 찾음 (${units.length}줄)`); return null; }
    const text = compact(plainText(body));
    if (lrcLines.length) {
      const cov = lyricCoverage(lrcLines, units);
      if (cov < MIN_COVERAGE) { logNamu(`  ✗ ${name}: 가사 내용이 안 맞음 (${Math.round(cov * 100)}%)`); return null; }
      logNamu(`  ✓ ${name}: 번안 ${units.length}줄 · 가사 ${Math.round(cov * 100)}% 일치`);
    } else if (av.length && !av.some((a) => text.includes(a))) {
      logNamu(`  ✗ ${name}: 페이지에 가수 이름 없음`);
      return null;
    } else {
      logNamu(`  ✓ ${name}: 번안 ${units.length}줄`);
    }
    const title = h.title || (html.match(/<title>([^<]*?)\s*-\s*보카로 가사 위키/) || [])[1] || h.href;
    return { title, units, text, origTitle: originalTitleFrom(html), source: 'vocaro', path: h.href };
  };

  const tried = new Set();
  // 1) 첫 자음 색인 + 최근 번역 목록
  for (const t of titles) {
    const path = indexPathFor(t);
    if (!path) continue;
    let entries;
    try {
      entries = await getIndex(path);
    } catch (e) {
      logNamu(`  ✗ 색인을 못 읽음 (${e.message})`);
      break;
    }
    const hits = matchIndex(entries, t);
    if (!hits.length) {
      logNamu(`  - 색인 ${path}에 "${t}" 없음`);
      continue;
    }
    for (const h of hits) {
      if (tried.has(h.href)) continue;
      tried.add(h.href);
      const doc = await tryPage(h);
      if (doc) return doc;
    }
  }

  // 2) 색인에 아직 없는 새 곡 → 다음 검색으로 주소 찾기 (카카오 키 있을 때)
  const key = await getKakaoKey().catch(() => '');
  if (key) {
    try {
      const res = await daumWebSearch(`${cleanTitle(koTitle)} 보카로 가사 위키`, key);
      const hrefs = [...new Set(res
        .map((r) => (r.url.match(/^https?:\/\/vocaro\.wikidot\.com(\/[^?#:]+)$/) || [])[1])
        .filter((h) => h && !h.startsWith('/allsongs') && !tried.has(h)))].slice(0, 3);
      if (!hrefs.length) logNamu('  - 다음 검색에도 보카로 가사 위키 페이지 없음');
      for (const href of hrefs) {
        tried.add(href);
        const doc = await tryPage({ href, title: '' });
        if (doc) return doc;
      }
    } catch (e) {
      logNamu(`  - 다음 검색 실패: ${e.message}`);
    }
  }
  return null;
}

/**
 * 사용자가 주소로 지정한 보카로 가사 위키 페이지 읽기 (검사 없이 원문/번역만 확인)
 * href: "/6900000000" 같은 경로
 */
export async function readVocaroPage(href) {
  logNamu(`[주소로 지정] 보카로 가사 위키 ${href}`);
  const r = await fetch(`${BASE}${href}`);
  if (!r.ok) { logNamu(`  ✗ 페이지를 못 열었어요 (${r.status})`); return null; }
  const html = await r.text();
  const body = pageContent(html);
  const units = extractUnits(htmlToLines(body));
  if (units.length < 4) { logNamu(`  ✗ 원문/번역 줄을 못 찾음 (${units.length}줄)`); return null; }
  const title = (html.match(/<title>([^<]*?)\s*-\s*보카로 가사 위키/) || [])[1] || href;
  logNamu(`  ✓ ${title}: 가사 ${units.length}줄`);
  return { title: decode(title), units, text: compact(plainText(body)), origTitle: originalTitleFrom(html), source: 'vocaro', path: href };
}
