// 서비스 워커: 엔진 + 화면 연결 + 단축키
import { addView, resumeIfNeeded } from './lib/engine.js';
import { resetMissingTranslations } from './lib/resolver.js';

// 툴바 아이콘 클릭 → 사이드패널 열기
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch((e) => console.error(e));

// 화면(사이드패널, 오버레이) 연결
chrome.runtime.onConnect.addListener((port) => {
  if (port.name === 'view' || port.name.startsWith('view:')) addView(port);
});

// 설치·업데이트 직후, 이미 열려 있는 치지직·유튜브 탭에도 오버레이 넣기
// (크롬은 페이지를 새로 열 때만 content script를 넣어서, 업데이트 후엔 탭을 새로고침해야 했음)
export async function injectOverlayIntoOpenTabs() {
  const tabs = await chrome.tabs.query({ url: ['https://chzzk.naver.com/*', 'https://www.youtube.com/*'] }).catch(() => []);
  for (const t of tabs) {
    chrome.scripting.executeScript({ target: { tabId: t.id }, files: ['overlay.js'] }).catch(() => {});
  }
  return tabs.length;
}
chrome.runtime.onInstalled.addListener((d) => {
  injectOverlayIntoOpenTabs();
  // 업데이트로 번안 찾는 방식이 바뀌었을 수 있으니, "번안 없음" 기록은 지우고 다시 찾게 함
  if (d.reason === 'update') resetMissingTranslations().catch(() => {});
});
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.type === 'inject-overlay') {
    injectOverlayIntoOpenTabs().then((n) => reply({ tabs: n }));
    return true;
  }
});

// 워커가 다시 켜졌을 때 실행 중이던 상태 복구
resumeIfNeeded();
