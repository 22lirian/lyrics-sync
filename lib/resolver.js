// 곡 → 가사(LRCLIB) + 번안(나무위키) 조합
import {
  autoSearch, loadMapping, saveMapping, lrclibSearch, dedupe,
  cleanTitle, splitArtist, similarity, normalize, parseLrc, stripArtistPrefix,
} from './lyrics.js';
import { lookupNamu, needsTranslation, compact, alignTranslations, NamuBlockedError, lyricCoverage, readNamuPage } from './namu.js';

/** 레코드의 가사 줄 (번안 대조용) */
function recordLines(rec) {
  if (rec?.syncedLyrics) return parseLrc(rec.syncedLyrics);
  if (rec?.plainLyrics) return rec.plainLyrics.split(/\r?\n/).map((t) => ({ text: t.trim() }));
  return [];
}

/** 번안이 이 가사와 실제로 맞는지 (안 맞으면 붙이지 않음) */
function namuFits(rec, doc) {
  if (!doc) return false;
  const lines = recordLines(rec);
  if (!lines.length) return true; // 가사가 없는 곡(나무위키만 있는 곡)
  return lyricCoverage(lines, doc.units) >= 0.35;
}
import { identifySong } from './websearch.js';
import { lookupVocaro, readVocaroPage } from './vocaro.js';
import { floSearch, floTrack, parseFloUrl } from './flo.js';
import { extractFromHtml } from './generic.js';
import { parseYouTubeUrl, youtubeVideo, descriptionLyrics, titleFromVideo } from './youtube.js';
import { logNamu } from './namu.js';
import { findPreset, presetRecord } from './presets.js';

const isKoreanText = (s = '') => {
  const letters = String(s).match(/\p{L}/gu) || [];
  const ko = String(s).match(/[가-힣]/g) || [];
  return letters.length > 0 && ko.length / letters.length >= 0.5;
};

const NAMU_RETRY_MS = 3 * 24 * 60 * 60 * 1000; // 번안 못 찾은 곡은 3일 뒤 재시도

const inflight = new Map();
function once(key, fn) {
  if (inflight.has(key)) return inflight.get(key);
  const p = fn().finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

const namuNote = (e) => (e instanceof NamuBlockedError ? e.message : `나무위키 검색 실패: ${e.message}`);
const namuOf = (doc) => (doc ? { title: doc.title, units: doc.units, source: doc.source || 'namu', ...(doc.path ? { path: doc.path } : {}), trFixV2: true } : null);

/** 싱크 가사가 없을 때 곡 길이(초)만이라도 LRCLIB에서 (추정 싱크용) */
async function findDuration(titles, song, doc = null) {
  const artists = splitArtist(song.artist);
  for (const t of titles.filter(Boolean)) {
    let list = [];
    try { list = await lrclibSearch({ q: cleanTitle(t) || t }); } catch { continue; }
    for (const c of list) {
      if (!c.duration) continue;
      const ts = similarity(normalize(t), normalize(c.trackName));
      const a = Math.max(0, ...artists.map((x) => similarity(normalize(x), normalize(c.artistName))));
      const named = doc && compact(c.artistName).length >= 2 && doc.text.includes(compact(c.artistName));
      // 길이는 추정에만 쓰니까 제목이 정확히 같으면 가수 표기가 달라도 인정 (보컬로이드: 작곡가 ↔ 가수)
      if (ts >= 0.95 || (ts >= 0.85 && (a >= 0.6 || named || !artists.length))) return Math.round(c.duration);
    }
  }
  // LRCLIB에 없으면 FLO의 정확한 곡 길이
  const flo = await floSearch(song).catch(() => null);
  return flo?.duration || 0;
}

/** 번안 찾기: 보카로 가사 위키(1순위) → 나무위키 */
/**
 * 번안 문서 찾기 순서
 *   1) 보카로 가사 위키
 *   2) 나무위키: 제목으로 문서 바로 열기 (제목·가수 뒤바뀐 경우도)
 *   3) 나무위키 검색 (제목·가수 뒤바뀐 경우도)
 * LRCLIB에는 제목·가수가 뒤바뀐 항목이 꽤 있음 (예: 제목 "米津玄師", 가수 "IRIS OUT").
 * 뒤바꾼 시도는 싱크 가사로 내용 확인이 될 때만 (엉뚱한 문서 방지)
 */
async function lookupAnyTranslation(params) {
  const excluded = new Set(params.exclude || []);
  const t = params.trackName || params.koTitle;
  const a = params.artistName || params.artist;
  const sw = params.lrcLines?.length && t && a && cleanTitle(t) !== cleanTitle(a)
    ? { ...params, koTitle: a, trackName: a, artist: t, artistName: t, directTitles: [], onlyDirect: false }
    : null;
  const orders = [params, sw].filter(Boolean);

  for (const p of orders) {
    if (p === sw) logNamu(`[보카로] 제목·가수 바꿔서: ${a} / ${t}`);
    const v = await lookupVocaro({ koTitle: p.koTitle, artist: p.artist, artistName: p.artistName, lrcLines: p.lrcLines || [] }).catch(() => null);
    if (v && !excluded.has(v.title)) return v;
  }
  try {
    for (const stage of ['docs', 'search']) {
      if (stage === 'search' && params.onlyDirect) break;
      for (const p of orders) {
        if (p === sw) logNamu(`[찾기] 제목·가수가 뒤바뀌었을 수 있어서 바꿔서 ${stage === 'docs' ? '문서 열기' : '검색'}: ${a} / ${t}`);
        const hit = await lookupNamu({ ...p, stage });
        if (hit) return hit;
      }
    }
  } catch (e) {
    if (e instanceof NamuBlockedError) throw e;
  }
  return null;
}

/** LRC 가사와 나무위키 원문이 얼마나 겹치는지 (0~1) */
function lyricOverlap(syncedLyrics, units) {
  const lines = parseLrc(syncedLyrics).filter((l) => l.text !== '♪');
  if (!lines.length) return 0;
  return alignTranslations(lines, units).filter((l) => l.tr).length / lines.length;
}

// ===== 다음 검색 결과 (곡당 한 번) =====
const idnCache = new Map();
function identify(song) {
  const k = String(song.id);
  if (!idnCache.has(k)) {
    const p = identifySong(song).catch((e) => { idnCache.delete(k); throw e; });
    idnCache.set(k, p);
  }
  return idnCache.get(k);
}

/**
 * 원제로 LRCLIB 싱크 가사 찾기
 * 채택 조건: 제목 유사도 0.85 이상 + 싱크 가사 + 아래 중 하나
 *   - 가수 유사도 0.6 이상
 *   - LRCLIB 가수명이 나무위키 문서 / 다음 검색 결과에 나옴 (테시마 아오이 ↔ 手嶌葵)
 *   - 가사 내용이 나무위키 원문과 60% 이상 겹침
 * 여러 개면 LRCLIB 검색 순서상 먼저 나온 것
 */
async function lrclibByTitle(origRaw, song, { doc = null, ctxText = '' } = {}) {
  const orig = cleanTitle(origRaw) || origRaw;
  if (!orig) return null;
  const artists = splitArtist(song.artist);
  const params = [...artists.slice(0, 2).map((a) => ({ track_name: orig, artist_name: a })), { track_name: orig }, { q: orig }];

  const seen = [];
  for (const p of params) {
    try { seen.push(...(await lrclibSearch(p))); } catch { /* 다음 */ }
    const hit = pick(seen);
    if (hit) return hit;
  }
  return null;

  function pick(list) {
    for (const c of dedupe(list)) {
      if (!c.syncedLyrics) continue;
      const t = similarity(normalize(orig), normalize(c.trackName));
      if (t < 0.85) continue;
      const a = Math.max(0, ...artists.map((x) => similarity(normalize(x), normalize(c.artistName))));
      const ca = compact(c.artistName);
      const named = ca.length >= 2 && ((doc && doc.text.includes(ca)) || (ctxText && ctxText.includes(ca)));
      if (a >= 0.6 || named || (doc && lyricOverlap(c.syncedLyrics, doc.units) >= 0.6)) return c;
    }
    return null;
  }
}

/**
 * 곡 → { record, candidates, fromCache, via, note }
 * 0) 저장된 매핑
 * 0.5) 보카로 가사 위키 (가사+번안) → 원제로 LRCLIB 싱크만
 * 1) 다음 검색으로 식별 (카카오 키가 있을 때)
 *    → 검색 결과의 나무위키 문서를 바로 열고, 원제로 LRCLIB 싱크 가사
 * 2) LRCLIB에서 송스튜디오 제목·가수로 직접 검색
 * 3) 나무위키 자체 검색 → 원제 → LRCLIB (1에서 문서를 못 찾았을 때)
 * 4) 나무위키에만 있으면 번안 가사만 (탭 모드)
 */
export function findLyrics(song) {
  return once(`find:${song.id}`, async () => {
    const cached = await loadMapping(song.id);
    const emptyRec = (r) => !r.syncedLyrics && !r.plainLyrics && !r.instrumental && !(r.namu?.units?.length);
    // 가사도 문서 가사도 없는 저장본(예전 버전에서 나무위키 가사만 쓰는 프리셋 곡이 비어 저장된 것)은 다시 찾음
    if (cached && !emptyRec(cached)) return { record: cached, candidates: [], fromCache: true };

    // 프리셋에 있는 곡: 정해 둔 LRCLIB 항목을 바로 받음 (번안은 ensureTranslation에서 정해 둔 문서로)
    const preset = await findPreset(song).catch(() => null);
    if (preset) {
      logNamu(`[프리셋] ${song.title} → ${preset.title}${preset.lyrics ? ` · LRCLIB ${preset.lyrics.id}` : ''}${preset.translation ? ` · 번안 ${preset.translation.title || preset.translation.path}` : ''}`);
      const pr = await presetRecord(preset);
      if (pr) {
        const record = await saveMapping(song.id, pr, false);
        if (!emptyRec(record)) return { record, candidates: [], fromCache: false, via: 'preset' };
        // 나무위키·보카로 위키 가사만 쓰는 프리셋 곡: 문서를 먼저 읽어서 원문+번안을 가사로
        const upd = record.presetTr ? await ensureTranslation(song, record).catch(() => null) : null;
        if (upd?.namu?.units?.length) return { record: upd, candidates: [], fromCache: false, via: 'preset' };
        logNamu('  ✗ 프리셋 문서에서 가사를 못 읽어서 평소처럼 찾아요');
        await chrome.storage.local.remove(`map:${song.id}`).catch(() => {});
      } else logNamu('  ✗ 프리셋 가사를 못 받아서 평소처럼 찾아요');
    }

    let note = '';
    let doc = null;

    // 0) 보카로 가사 위키 1순위: 가사와 번안이 한 페이지에 있음 → LRCLIB에서는 싱크(타이밍)만 가져옴
    const vdoc = await lookupVocaro({ koTitle: song.title, artist: song.artist }).catch(() => null);
    if (vdoc) {
      doc = vdoc;
      const titles = [...new Set([vdoc.origTitle, cleanTitle(song.title)].filter(Boolean))];
      for (const t of titles) {
        const lrc = await lrclibByTitle(t, song, { doc: vdoc }).catch(() => null);
        if (lrc && namuFits(lrc, vdoc)) {
          const record = await saveMapping(song.id, { ...lrc, namu: namuOf(vdoc), namuCheckedAt: Date.now() }, true);
          return { record, candidates: [], fromCache: false, via: 'vocaro' };
        }
      }
      // 싱크를 못 찾았으면 아래 단계에서 계속 찾고, 끝까지 없으면 보카로 가사 위키 가사를 그대로 씀
    }

    // 1) 다음 검색
    let idn = null;
    try {
      idn = await identify(song);
    } catch (e) {
      note = e.message;
    }
    if (idn) {
      if (!doc && idn.namuTitles.length) {
        try {
          doc = await lookupNamu({ koTitle: song.title, artist: song.artist, directTitles: idn.namuTitles, onlyDirect: true });
        } catch (e) {
          note = namuNote(e);
        }
      }
      const origs = [...new Set([doc?.origTitle, ...idn.origTitles].filter(Boolean))].slice(0, 4);
      for (const o of origs) {
        const lrc = await lrclibByTitle(o, song, { doc, ctxText: idn.text });
        if (lrc) {
          const fit = namuFits(lrc, doc) ? doc : null;
          const record = await saveMapping(song.id, { ...lrc, namu: namuOf(fit), namuCheckedAt: fit ? Date.now() : 0 }, true);
          return { record, candidates: [], fromCache: false, via: 'daum' };
        }
      }
    }

    // 2) LRCLIB 직접
    const { best, candidates } = await autoSearch(song);
    if (best) {
      const fit = namuFits(best, doc) ? doc : null;
      const record = await saveMapping(song.id, { ...best, namu: namuOf(fit), namuCheckedAt: fit ? Date.now() : 0 }, true);
      return { record, candidates, fromCache: false };
    }

    // 2.5) LRCLIB에 없는 한국어 곡 → FLO 가사 (싱크는 곡 길이로 추정)
    let flo = null;
    if (!doc) {
      flo = await floSearch(song).catch(() => null);
      if (flo && isKoreanText(flo.plainLyrics)) {
        const record = await saveMapping(song.id, { ...flo, namuCheckedAt: Date.now() }, true);
        return { record, candidates, fromCache: false, via: 'flo' };
      }
    }

    // 3) 나무위키 자체 검색
    if (!doc) {
      try {
        doc = await lookupAnyTranslation({ koTitle: song.title, artist: song.artist });
      } catch (e) {
        note = namuNote(e);
      }
      if (doc) {
        const lrc = await lrclibByTitle(doc.origTitle || doc.title, song, { doc, ctxText: idn?.text || '' });
        if (lrc) {
          const record = await saveMapping(song.id, { ...lrc, namu: namuOf(doc), namuCheckedAt: Date.now() }, true);
          return { record, candidates, fromCache: false };
        }
      }
    }

    // 4) 나무위키·보카로 가사 위키에만 있는 곡 (원문+번안을 가사로, 곡 길이는 LRCLIB/FLO)
    if (doc) {
      const duration = flo?.duration || (await findDuration([doc.origTitle, doc.title, song.title], song, doc));
      const base = { id: `${doc.source || 'namu'}:${doc.title}`, trackName: doc.title, artistName: song.artist, duration };
      const record = await saveMapping(song.id, { ...base, namu: namuOf(doc), namuCheckedAt: Date.now() }, true);
      return { record, candidates, fromCache: false };
    }
    // 5) FLO 가사라도 (외국어 곡 · 번안은 나중에 따로 찾음)
    if (flo) {
      const record = await saveMapping(song.id, flo, true);
      return { record, candidates, fromCache: false, via: 'flo' };
    }
    return { record: null, candidates, fromCache: false, note };
  });
}

/**
 * 번안이 아직 없으면 나무위키에서 찾아 붙이고 저장. 바뀌었으면 새 레코드 반환
 * - 같은 곡이라도 가사(LRCLIB 레코드)가 다르면 따로 찾음 (직접 고른 원제로 다시 찾을 수 있게)
 * - 저장할 때는 그 사이 바뀐 최신 매핑에 번안만 얹음 (예전 가사로 덮어쓰지 않음)
 */
export function ensureTranslation(song, record, { force = false } = {}) {
  return once(`tr:${song.id}:${record?.id}${force ? ':force' : ''}`, async () => {
    if (!record) return record;
    let rejected = Array.isArray(record.namuRejected) ? record.namuRejected : [];
    const prevNamu = record.namu || null; // 다른 번안을 못 찾으면 이걸 그대로 둠
    if (record.namu) {
      if (!force) return record;
      // 다시 찾기: 지금 붙은 번안 문서는 빼고 찾음
      rejected = [...new Set([...rejected, record.namu.title])];
      record = { ...record, namu: null, namuRejected: rejected };
    }
    if (!force && record.namuCheckedAt && Date.now() - record.namuCheckedAt < NAMU_RETRY_MS) return record;

    // 가사가 없는 프리셋 곡(나무위키 가사만 씀)은 번안 문서가 곧 가사라 꼭 읽어야 함
    const docOnly = !!record.presetTr && !recordLines(record).length;
    if (!docOnly && !needsTranslation(record)) {
      const latest = (await loadMapping(song.id)) || record;
      if (String(latest.id) !== String(record.id)) return latest;
      return saveMapping(song.id, { ...latest, namuCheckedAt: Date.now() }, latest.auto);
    }
    // 프리셋이 정해 둔 번안 문서가 있으면 먼저 (가사 내용이 맞을 때만 채택)
    const pt = record.presetTr;
    if (pt && !rejected.includes(pt.title)) {
      let pdoc = null;
      try {
        if (pt.source === 'vocaro' && pt.path) pdoc = await readVocaroPage(pt.path);
        else if (pt.source === 'url' && pt.url) pdoc = await readWebTranslation(pt.url, record);
        else if (pt.source === 'namu' && pt.title) {
          pdoc = await lookupNamu({ koTitle: song.title, artist: song.artist, trackName: record.trackName, artistName: record.artistName, directTitles: [pt.title], onlyDirect: true, lrcLines: recordLines(record), stage: 'docs' });
        }
      } catch { /* 아래 평소 찾기 */ }
      if (pdoc && (!recordLines(record).length || namuFits(record, pdoc))) {
        logNamu(`[프리셋] 번안 ✓ ${pdoc.title}`);
        const latest = (await loadMapping(song.id)) || record;
        if (String(latest.id) === String(record.id)) {
          return saveMapping(song.id, { ...latest, namu: namuOf(pdoc), namuCheckedAt: Date.now() }, latest.auto);
        }
      } else {
        logNamu(`[프리셋] 번안 문서 ${pt.title || pt.path}가 안 맞아서 평소처럼 찾아요`);
      }
    }
    let directTitles = [];
    try {
      directTitles = (await identify(song))?.namuTitles || [];
    } catch { /* 다음 검색 없이 진행 */ }
    const doc = await lookupAnyTranslation({
      koTitle: song.title,
      artist: song.artist,
      trackName: stripArtistPrefix(record.trackName, record.artistName), // "King Gnu - 三文小説" → "三文小説"
      artistName: record.artistName,
      directTitles,
      lrcLines: recordLines(record), // 실제 가사와 맞는 문서만
      exclude: rejected,
    });
    const latest = (await loadMapping(song.id)) || record;
    if (String(latest.id) !== String(record.id)) {
      // 찾는 동안 다른 가사로 바뀜 → 찾은 번안이 그 가사에 맞으면 얹고, 아니면 최신 매핑은 건드리지 않음
      if (!doc || (latest.namu && !force) || !namuFits(latest, doc)) return latest;
      return saveMapping(song.id, { ...latest, namu: namuOf(doc), namuCheckedAt: Date.now(), namuRejected: rejected }, latest.auto);
    }
    if (!doc && force && prevNamu) {
      logNamu('[다른 번안 찾기] 다른 문서를 못 찾아서 지금 번안을 그대로 둬요');
      return saveMapping(song.id, { ...latest, namu: prevNamu, namuCheckedAt: Date.now() }, latest.auto);
    }
    return saveMapping(song.id, { ...latest, namu: namuOf(doc), namuCheckedAt: Date.now(), namuRejected: rejected }, latest.auto);
  });
}

/**
 * 수동으로 고른 LRCLIB 후보 저장
 * 번안은 LRC 버전이 아니라 곡에 딸린 거라, 이전에 찾아둔 번안이 있으면 그대로 유지 (새 LRC 줄에 다시 맞춰 붙음)
 * 번안이 없던 곡은 새로 고른 원제로 다시 찾도록 확인 기록을 지움
 */
/**
 * 일반 가사(싱크 없음) → 같은 곡의 LRCLIB 싱크 가사
 * 가사 내용이 50% 이상 맞을 때만 (다른 곡으로 바뀌지 않게)
 * @param units 비교할 가사 줄 [{orig}] (없으면 rec.plainLyrics)
 */
export async function syncedFor(rec, titles = [], artist = '', units = null) {
  if (!rec || rec.syncedLyrics || rec.instrumental) return null;
  units = units || String(rec.plainLyrics || '').split('\n').map((t) => t.trim()).filter(Boolean).map((t) => ({ orig: t, tr: t }));
  if (units.length < 4) return null;
  const who = rec.artistName || artist || '';
  const doc = { title: rec.trackName || '', units, text: compact(`${who} ${artist}`) };
  for (const t of [...new Set(titles.map((x) => String(x || '').trim()).filter(Boolean))]) {
    const lrc = await lrclibByTitle(t, { artist: who }, { doc }).catch(() => null);
    if (lrc && String(lrc.id) !== String(rec.id) && lyricCoverage(parseLrc(lrc.syncedLyrics), units) >= 0.5) {
      logNamu(`  ✓ 같은 곡 싱크 가사 찾음: LRCLIB ${lrc.trackName} — ${lrc.artistName}`);
      return { ...lrc, duration: lrc.duration || rec.duration || 0 };
    }
  }
  return null;
}

/**
 * 사용자가 고른 후보 저장
 * 일반 가사(FLO·LRCLIB 싱크 없는 것)면 같은 곡 싱크 가사를 한 번 더 찾아서 있으면 그걸로
 */
export async function saveManualPick(songId, cand, { upgrade = true } = {}) {
  if (upgrade && cand && !cand.syncedLyrics && cand.plainLyrics) {
    const up = await syncedFor(cand, [cand.trackName]).catch(() => null);
    if (up) cand = up;
  }
  const prev = await loadMapping(songId);
  const namu = prev?.namu || null;
  // 노래책 이름은 가사를 다시 골라도 유지
  return saveMapping(songId, { ...cand, namu, namuCheckedAt: namu ? prev.namuCheckedAt || Date.now() : 0, names: prev?.names || [], songTitle: prev?.songTitle || '', songArtist: prev?.songArtist || '', aliases: prev?.aliases || null, presetKey: prev?.presetKey || '', fromPreset: false }, false);
}

/**
 * 확장 업데이트 후: 예전 로직으로 "번안 없음"이 기록된 곡들을 다시 찾도록 기록 지움
 */
function englishUnits(units = []) {
  if (!units.length) return false;
  const latin = units.filter((u) => /[A-Za-z]/.test(u.orig) && !/[\u3040-\u30ff\u4e00-\u9fff]/.test(u.orig)).length;
  return latin / units.length >= 0.6;
}

export async function resetMissingTranslations() {
  const all = await chrome.storage.local.get(null);
  const patch = {};
  for (const [k, v] of Object.entries(all)) {
    if (!k.startsWith('map:') || !v) continue;
    if (!v.namu && v.namuCheckedAt) patch[k] = { ...v, namuCheckedAt: 0 };
    // 영어 가사 번안: 예전엔 "발음 + 번역"을 번역 한 줄로 붙여서 저장했음 → 한 번 다시 읽게
    else if (v.namu && !v.namu.trFixV2 && englishUnits(v.namu.units)) patch[k] = { ...v, namu: null, namuCheckedAt: 0 };
  }
  if (Object.keys(patch).length) await chrome.storage.local.set(patch);
  return Object.keys(patch).length;
}

/**
 * 네이버 블로그 PC 주소는 본문이 안쪽 창(iframe)에 있어서 못 읽음 → 모바일 주소로 바꿔서 읽음
 *   blog.naver.com/아이디/글번호, blog.naver.com/PostView.naver?blogId=..&logNo=.. → m.blog.naver.com/아이디/글번호
 */
export function mobileBlogUrl(url = '') {
  try {
    const u = new URL(url);
    if (!/^(www\.)?blog\.naver\.com$/i.test(u.hostname)) return url;
    const id = u.searchParams.get('blogId'), no = u.searchParams.get('logNo');
    if (id && no) return `https://m.blog.naver.com/${id}/${no}`;
    const m = u.pathname.match(/^\/([^/]+)\/(\d+)/);
    if (m) return `https://m.blog.naver.com/${m[1]}/${m[2]}`;
  } catch { /* 그대로 */ }
  return url;
}

/** 붙여넣은 주소 → { site, key } (보카로 가사 위키 / 나무위키) */
export function parseLyricsUrl(text = '') {
  const t = String(text).trim();
  const flo = parseFloUrl(t) || (t.match(/^flo\s*[:：]?\s*(\d+)$/i) || [])[1];
  if (flo) return { site: 'flo', key: flo };
  const lrc = (t.match(/lrclib\.net\/api\/get\/(\d+)/i) || t.match(/^lrclib\s*[:：]?\s*(\d+)$/i) || [])[1];
  if (lrc) return { site: 'lrclib', key: lrc };
  const yt = parseYouTubeUrl(t);
  if (yt) return { site: 'youtube', key: yt };
  let m = t.match(/^(?:https?:\/\/)?vocaro\.wikidot\.com(\/[^?#\s]+)/i);
  if (m) return { site: 'vocaro', key: m[1] };
  m = t.match(/^(?:https?:\/\/)?(?:www\.)?namu\.wiki\/w\/([^?#\s]+)/i);
  if (m) {
    let title = m[1];
    try { title = decodeURIComponent(title); } catch { /* 그대로 */ }
    return { site: 'namu', key: title };
  }
  if (/^https?:\/\/\S+$/i.test(t)) return { site: 'web', key: mobileBlogUrl(t) };
  return null;
}

/**
 * 주소로 지정한 페이지에서 가사·번안 가져와 이 곡에 저장
 * 1) 이미 싱크 가사가 있고 페이지 원문과 맞으면 → 번안만 붙임
 * 2) 아니면 페이지의 원제로 LRCLIB 싱크 가사를 찾아 같이 저장
 * 3) 싱크 가사가 없으면 → 페이지의 원문+번안을 가사로 (직접 넘기기 모드)
 * @returns {{ record, how } | { error }}
 */
export async function pickFromUrl(song, url) {
  const p = parseLyricsUrl(url);
  if (!p) return { error: '가사 페이지 주소가 아니에요 (FLO·LRCLIB·보카로 가사 위키·나무위키·유튜브·블로그 주소, 또는 flo:곡번호 / lrclib:번호)' };
  if (p.site === 'flo') return pickFromFlo(song, p.key);
  if (p.site === 'lrclib') return pickFromLrclib(song, p.key);
  if (p.site === 'youtube') return pickFromYouTube(song, p.key);
  if (p.site === 'web') return pickFromWeb(song, p.key);
  let doc;
  try {
    doc = p.site === 'vocaro' ? await readVocaroPage(p.key) : await readNamuPage(p.key);
  } catch (e) {
    return { error: e.message };
  }
  if (!doc) return { error: '그 페이지에서 원문/번역 가사를 찾지 못했어요 (번안 찾기 기록 참고)' };

  const prev = await loadMapping(song.id);
  const namu = namuOf(doc);
  // 싱크 가사일 때만 가사를 살리고 번안만 붙임. 일반 가사면 문서의 원문+번안으로 바꿈
  if (prev?.syncedLyrics && lyricCoverage(recordLines(prev), doc.units) >= 0.2) {
    const record = await saveMapping(song.id, { ...prev, namu, namuCheckedAt: Date.now(), namuRejected: [] }, false);
    return { record, how: '주소로 번안 지정' };
  }
  const lrc = await lrclibByTitle(doc.origTitle || doc.title, song, { doc }).catch(() => null);
  if (lrc) {
    const record = await saveMapping(song.id, { ...lrc, namu, namuCheckedAt: Date.now() }, false);
    return { record, how: '주소로 지정 (싱크 가사 찾음)' };
  }
  const duration = await findDuration([doc.origTitle, doc.title, song.title], song, doc);
  const record = await saveMapping(song.id, {
    id: `${doc.source}:${doc.title}`, trackName: doc.title, artistName: song.artist, duration, namu, namuCheckedAt: Date.now(),
  }, false);
  return { record, how: '주소로 지정 (싱크 없음 · 직접 넘기기)' };
}

/**
 * FLO 곡 주소로 지정
 * LRCLIB에 같은 곡 싱크 가사가 있고 가사가 맞으면 그걸, 없으면 FLO 가사 + 곡 길이로 추정 싱크
 */
async function pickFromFlo(song, id) {
  let flo;
  try {
    flo = await floTrack(id);
  } catch (e) {
    return { error: `FLO에서 곡을 못 가져왔어요 (${e.message})` };
  }
  if (!flo) return { error: 'FLO에서 곡을 찾지 못했어요' };
  if (!flo.plainLyrics) return { error: `FLO에 "${flo.trackName}" 가사가 없어요` };

  // 같은 곡의 싱크 가사가 LRCLIB에 있으면 그걸로 (가사 내용이 FLO와 맞을 때만)
  const floDoc = { title: flo.trackName, units: flo.plainLyrics.split('\n').filter(Boolean).map((t) => ({ orig: t, tr: t })), text: compact(flo.artistName) };
  const lrc = await lrclibByTitle(flo.trackName, { ...song, artist: flo.artistName || song.artist }, { doc: floDoc }).catch(() => null);
  if (lrc && lyricCoverage(parseLrc(lrc.syncedLyrics), floDoc.units) >= 0.5) {
    const record = await saveMapping(song.id, { ...lrc, duration: lrc.duration || flo.duration }, false);
    return { record, how: 'FLO 주소로 지정 (LRCLIB 싱크 가사)' };
  }
  const prev = await loadMapping(song.id);
  const keepNamu = prev?.namu && lyricCoverage(recordLines(flo), prev.namu.units) >= 0.35 ? prev.namu : null;
  const record = await saveMapping(song.id, { ...flo, namu: keepNamu, namuCheckedAt: keepNamu ? Date.now() : 0 }, false);
  return { record, how: 'FLO 주소로 지정 (곡 길이로 추정 싱크)' };
}

/**
 * 아무 사이트 주소로 지정 (가사·번역 블로그 등)
 * - 원문/번역 짝이 있으면: 지금 싱크 가사와 맞으면 번안만, 아니면 그 가사로 (추정 싱크)
 * - 가사만 있으면: 그 가사로 (추정 싱크), 맞는 번안이 이미 있으면 유지
 */
async function pickFromWeb(song, url) {
  logNamu(`[주소로 지정] ${url}`);
  let html;
  try {
    const r = await fetch(url, { credentials: 'omit' });
    if (!r.ok) return { error: `페이지를 못 열었어요 (${r.status})` };
    html = await r.text();
  } catch (e) {
    return { error: `페이지를 못 열었어요 (${e.message}). 사이트 읽기 권한을 허용했는지 확인해 주세요` };
  }
  const ex = extractFromHtml(html);
  const prev = await loadMapping(song.id);
  const prevHasLyrics = prev && (prev.syncedLyrics || prev.plainLyrics);
  const name = ex.title || url;

  if (ex.units) {
    logNamu(`  ✓ 원문/번역 ${ex.units.length}줄`);
    const doc = { title: name, units: ex.units, text: compact(ex.lines.join(' ')), origTitle: '', source: 'web', path: url };
    // 지금 가사가 싱크 가사이고 내용이 맞으면 번안만 붙임 (싱크는 살림)
    // 싱크 없는 일반 가사면 페이지의 원문+번안을 가사로 바꿈 — 원문과 번안이 한 페이지라 줄이 정확히 맞음
    // (예: 프리셋 LRCLIB 일반 가사가 다른 표기·다른 판이라 블로그 번안을 넣어도 기존 가사가 안 바뀌던 문제)
    if (prev?.syncedLyrics && lyricCoverage(recordLines(prev), doc.units) >= 0.2) {
      const record = await saveMapping(song.id, { ...prev, namu: namuOf(doc), namuCheckedAt: Date.now(), namuRejected: [] }, false);
      return { record, how: '주소로 번안 지정' };
    }
    // 같은 곡 싱크 가사가 LRCLIB에 있으면 그걸 쓰고, 번안은 이 페이지 것을 붙임
    const lrc = await syncedFor({ id: `web:${url}`, trackName: name }, [song.title, ex.title], song.artist, ex.units).catch(() => null);
    if (lrc) {
      const record = await saveMapping(song.id, { ...lrc, namu: namuOf(doc), namuCheckedAt: Date.now(), namuRejected: [] }, false);
      return { record, how: '주소로 지정 (싱크 가사 찾음 · 번안은 이 페이지)' };
    }
    const duration = prev?.duration || (await findDuration([song.title], song, doc));
    const record = await saveMapping(song.id, {
      id: `web:${url}`, trackName: name, artistName: song.artist, duration, namu: namuOf(doc), namuCheckedAt: Date.now(),
    }, false);
    return { record, how: '주소로 지정 (추정 싱크)' };
  }
  if (ex.plain) {
    logNamu(`  ✓ 가사 ${ex.plain.length}줄`);
    const rec = { id: `web:${url}`, trackName: name, artistName: song.artist, plainLyrics: ex.plain.join('\n'), syncedLyrics: null };
    const lrc = await syncedFor(rec, [song.title, ex.title], song.artist).catch(() => null);
    if (lrc) {
      const keep = prev?.namu && lyricCoverage(parseLrc(lrc.syncedLyrics), prev.namu.units) >= 0.35 ? prev.namu : null;
      const record = await saveMapping(song.id, { ...lrc, namu: keep, namuCheckedAt: keep ? Date.now() : 0 }, false);
      return { record, how: '주소로 지정 (싱크 가사 찾음)' };
    }
    const keepNamu = prev?.namu && lyricCoverage(recordLines(rec), prev.namu.units) >= 0.35 ? prev.namu : null;
    const duration = prev?.duration || (await findDuration([song.title], song));
    const record = await saveMapping(song.id, { ...rec, duration, namu: keepNamu, namuCheckedAt: keepNamu ? Date.now() : 0 }, false);
    return { record, how: '주소로 지정 (추정 싱크)' };
  }
  logNamu(`  ✗ 가사처럼 보이는 부분을 못 찾음 (본문 ${ex.lines.length}줄)`);
  return { error: '그 페이지에서 가사를 못 찾았어요. 자바스크립트로 내용을 그리는 사이트일 수 있어요' };
}

/**
 * 유튜브 영상 설명란의 가사로 지정
 * - 원문/번역 짝: 지금 싱크 가사와 맞으면 번안만, 아니면 그 가사로 (영상 길이로 추정 싱크)
 * - 가사만: LRCLIB에 같은 곡 싱크 가사가 있고 내용이 맞으면 그걸, 없으면 설명란 가사 + 영상 길이로 추정 싱크
 */
async function pickFromYouTube(song, id) {
  logNamu(`[주소로 지정] YouTube ${id}`);
  let v;
  try {
    v = await youtubeVideo(id);
  } catch (e) {
    return { error: `유튜브 영상 정보를 못 읽었어요 (${e.message})` };
  }
  const ex = descriptionLyrics(v.description);
  const prev = await loadMapping(song.id);
  const prevHasLyrics = prev && (prev.syncedLyrics || prev.plainLyrics);
  const vt = titleFromVideo(v.title);

  if (ex.units) {
    logNamu(`  ✓ 설명란 원문/번역 ${ex.units.length}줄`);
    const doc = { title: v.title, units: ex.units, text: compact(`${v.title} ${v.author} ${v.description}`), origTitle: vt, source: 'youtube' };
    if (prevHasLyrics && lyricCoverage(recordLines(prev), doc.units) >= 0.2) {
      const record = await saveMapping(song.id, { ...prev, namu: namuOf(doc), namuCheckedAt: Date.now(), namuRejected: [] }, false);
      return { record, how: '유튜브 설명란으로 번안 지정' };
    }
    const lrc = await lrclibByTitle(vt || song.title, song, { doc }).catch(() => null);
    if (lrc && namuFits(lrc, doc)) {
      const record = await saveMapping(song.id, { ...lrc, namu: namuOf(doc), namuCheckedAt: Date.now() }, false);
      return { record, how: '유튜브 설명란 (LRCLIB 싱크 가사 + 번안)' };
    }
    const record = await saveMapping(song.id, {
      id: `yt:${id}`, trackName: v.title, artistName: v.author, duration: v.duration, namu: namuOf(doc), namuCheckedAt: Date.now(),
    }, false);
    return { record, how: '유튜브 설명란 (영상 길이로 추정 싱크)' };
  }

  if (ex.plain) {
    logNamu(`  ✓ 설명란 가사 ${ex.plain.length}줄 · 영상 길이 ${Math.floor(v.duration / 60)}:${String(v.duration % 60).padStart(2, '0')}`);
    const rec = { id: `yt:${id}`, trackName: v.title, artistName: v.author, plainLyrics: ex.plain.join('\n'), syncedLyrics: null, duration: v.duration };
    // 같은 곡 싱크 가사가 LRCLIB에 있고 설명란 가사와 맞으면 그걸로
    const asDoc = { title: v.title, units: ex.plain.map((t) => ({ orig: t, tr: t })), text: compact(`${v.title} ${v.author} ${v.description}`) };
    for (const t of [...new Set([vt, cleanTitle(song.title)].filter(Boolean))]) {
      const lrc = await lrclibByTitle(t, song, { doc: asDoc }).catch(() => null);
      if (lrc && lyricCoverage(parseLrc(lrc.syncedLyrics), asDoc.units) >= 0.5) {
        const keep = prev?.namu && lyricCoverage(parseLrc(lrc.syncedLyrics), prev.namu.units) >= 0.35 ? prev.namu : null;
        const record = await saveMapping(song.id, { ...lrc, namu: keep, namuCheckedAt: keep ? Date.now() : 0 }, false);
        return { record, how: '유튜브 설명란으로 확인 (LRCLIB 싱크 가사)' };
      }
    }
    const keepNamu = prev?.namu && lyricCoverage(recordLines(rec), prev.namu.units) >= 0.35 ? prev.namu : null;
    const record = await saveMapping(song.id, { ...rec, namu: keepNamu, namuCheckedAt: keepNamu ? Date.now() : 0 }, false);
    return { record, how: '유튜브 설명란 (영상 길이로 추정 싱크)' };
  }

  logNamu('  ✗ 설명란에서 가사를 못 찾음');
  return { error: '영상 설명란에 가사가 없어요 (댓글 속 가사는 가져올 수 없어요)' };
}

/** LRCLIB 번호로 지정 (lrclib.net/api/get/123 또는 lrclib:123) */
async function pickFromLrclib(song, id) {
  let j;
  try {
    const r = await fetch(`https://lrclib.net/api/get/${encodeURIComponent(id)}`, { cache: 'no-store' });
    if (r.status === 404) return { error: `LRCLIB ${id}번 곡이 없어요` };
    if (!r.ok) return { error: `LRCLIB 오류 ${r.status}` };
    j = await r.json();
  } catch (e) {
    return { error: `LRCLIB에서 못 가져왔어요 (${e.message})` };
  }
  if (!j?.syncedLyrics && !j?.plainLyrics) return { error: `LRCLIB ${id}번은 가사가 없어요` };
  const record = await saveManualPick(song.id, { id: j.id, trackName: j.trackName, artistName: j.artistName, albumName: j.albumName, duration: j.duration, instrumental: !!j.instrumental, syncedLyrics: j.syncedLyrics || null, plainLyrics: j.plainLyrics || null }, { upgrade: false }); // lrclib:번호는 사용자가 정확히 고른 것
  return { record, how: j.syncedLyrics ? 'LRCLIB 번호로 지정 (싱크)' : 'LRCLIB 번호로 지정 (싱크 없음 · 추정)' };
}

/** 프리셋이 번안 페이지로 지정한 일반 사이트(블로그 등) 읽기. 그 사이트 읽기 권한이 있어야 함 */
async function readWebTranslation(url, record) {
  const origin = new URL(url).origin;
  const ok = await chrome.permissions?.contains?.({ origins: [`${origin}/*`] }).catch(() => false);
  if (!ok) { logNamu(`[프리셋] ${new URL(url).hostname} 읽기 허용이 필요해요 (설정 → 프리셋)`); return null; }
  const r = await fetch(url, { credentials: 'omit' });
  if (!r.ok) return null;
  const ex = extractFromHtml(await r.text());
  if (!ex.units) return null;
  return { title: ex.title || url, units: ex.units, text: compact(ex.lines.join(' ')), origTitle: '', source: 'web', path: url };
}
