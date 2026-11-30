// 송스튜디오 공개 API
const API = 'https://api.songstudio.live/api/v1';

/**
 * 입력값에서 스트리머 slug 추출
 * - "red레드"
 * - "@red레드"
 * - "https://www.songstudio.live/@red%EB%A0%88%EB%93%9C"
 */
export function parseSlug(input = '') {
  let s = input.trim();
  const m = s.match(/songstudio\.live\/@([^/?#]+)/i);
  if (m) s = m[1];
  s = s.replace(/^@/, '');
  try {
    s = decodeURIComponent(s);
  } catch {
    // 이미 디코딩된 값
  }
  return s.trim();
}

export async function resolveUserId(slug) {
  const r = await fetch(`${API}/users/by-slug/${encodeURIComponent(slug)}`, { cache: 'no-store' });
  if (!r.ok) throw new Error(`스트리머를 찾을 수 없어요 (${r.status})`);
  const j = await r.json();
  if (!j?.userId) throw new Error('스트리머 ID를 받지 못했어요');
  return j.userId;
}

/**
 * 진행 중 공연 조회
 * 반환 예: { title, performanceStatus: "inprogress", currentSong: {title, artist},
 *           queue: [{ id, title, artist, status: "finished" | "playing" | "waiting" }] }
 * 공연이 없으면 null
 */
export async function fetchActivePerformance(userId) {
  const r = await fetch(`${API}/users/${userId}/active-performance`, { cache: 'no-store' });
  if (r.status === 204 || r.status === 404) return null;
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const text = await r.text();
  if (!text) return null;
  const j = JSON.parse(text);
  return j && typeof j === 'object' ? j : null;
}

/** 스트리머 정보 공통 모양 */
function toStreamer(u, extra = {}) {
  const prof = (u.platformProfiles || [])[0] || {};
  return {
    id: u.id,
    slug: u.slug,
    name: u.displayName || prof.channelName || u.slug,
    image: prof.channelImageUrl || null,
    ...extra,
  };
}

/** 방송 이름으로 스트리머 검색 (송스튜디오 통합 검색과 같은 API) */
export async function searchStreamers(name, limit = 8) {
  const q = String(name || '').trim();
  if (!q) return [];
  const r = await fetch(`${API}/search/users?${new URLSearchParams({ channelName: q, page: '1', limit: String(limit) })}`, { cache: 'no-store' });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const text = await r.text();
  const j = text ? JSON.parse(text) : null;
  return (j?.users || []).map((u) => toStreamer(u));
}

/** 지금 라인업(공연 중/예정) 스트리머 */
export async function lineupNow() {
  let j = null;
  try {
    const r = await fetch(`${API}/lineup/board`, { cache: 'no-store' });
    if (!r.ok) return [];
    const text = await r.text();
    j = text ? JSON.parse(text) : null;
  } catch {
    return [];
  }
  const all = [...(j?.headliners || []), ...(j?.featured || []), ...(j?.normal || [])];
  const seen = new Set();
  const out = [];
  for (const p of all) {
    if (!p?.user?.id || seen.has(p.user.id)) continue;
    seen.add(p.user.id);
    out.push(toStreamer(p.user, { name: p.channelName || p.user.slug, show: p.showTitle || '' }));
  }
  return out;
}
