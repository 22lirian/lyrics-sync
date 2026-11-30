// 화면 → 엔진(서비스 워커) 연결
// 상태 구독 + 명령 보내기. 워커가 재시작돼 연결이 끊기면 다시 붙음
export function connectEngine(onState) {
  let port = null;
  let seq = 0;
  const waiting = new Map();
  let pingTimer = null;

  const connect = () => {
    try {
      port = chrome.runtime.connect({ name: 'view' });
    } catch {
      setTimeout(connect, 1000);
      return;
    }
    port.onMessage.addListener((msg) => {
      if (msg?.type === 'state') onState(msg.state);
      else if (msg?.type === 'reply' && waiting.has(msg.reqId)) {
        waiting.get(msg.reqId)(msg.result);
        waiting.delete(msg.reqId);
      }
    });
    port.onDisconnect.addListener(() => {
      port = null;
      for (const r of waiting.values()) r(null);
      waiting.clear();
      setTimeout(connect, 500);
    });
  };
  connect();

  // 워커가 잠들지 않게 + 연결 확인
  pingTimer = setInterval(() => { try { port?.postMessage({ type: 'ping' }); } catch { /* 재연결 대기 */ } }, 20000);

  /** 명령 보내기. 결과가 필요하면 await */
  const cmd = (name, args = {}) =>
    new Promise((resolve) => {
      if (!port) return resolve(null);
      const reqId = ++seq;
      waiting.set(reqId, resolve);
      try {
        port.postMessage({ type: 'cmd', name, args, reqId });
      } catch {
        waiting.delete(reqId);
        resolve(null);
      }
    });

  return { cmd, close: () => { clearInterval(pingTimer); port?.disconnect(); } };
}

/** 가사 줄 중 지금 위치 (엔진과 같은 계산) */
export function activeIndexOf(st, now = Date.now()) {
  if (!st?.lines?.length) return -1;
  if (st.synced && st.mode === 'auto') {
    if (st.anchor == null) return -1;
    const pos = (((st.pausedAt || now) - st.anchor) / 1000) * (st.rate || 1);
    const L = st.lines;
    let lo = 0, hi = L.length - 1, ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (L[mid].t <= pos) { ans = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return ans;
  }
  return st.tapIndex;
}
