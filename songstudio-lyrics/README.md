# 송스튜디오 가사 뷰어

노래 방송을 볼 때 지금 부르는 곡의 **싱크 가사와 한국어 번안**을 띄워 주는 크롬 확장 프로그램(Manifest V3)입니다.

- **노래 검색**: 곡을 검색해서 고르면 가사를 바로 띄워요. 싱크 가사가 없으면 곡 길이로 어림해서 흘려 주고, 한 번 [싱크 따기]로 맞춰 두면 기억해요.
- **송스튜디오 공연 불러오기**: [songstudio.live](https://songstudio.live) 셋리스트를 따라 곡이 바뀔 때마다 가사를 자동으로 바꿔요.
- **번안**: 보카로 가사 위키 → 나무위키 순으로 번안 문서를 찾아 줄마다 붙여요.
- **치지직 오버레이**: 방송 화면 위에 가사를 띄울 수 있어요.
- **프리셋**: 곡마다 가사·번안을 어디서 가져올지 정해 둔 JSON 파일을 가져오고 내보낼 수 있어요 (가사 글자는 들어 있지 않음).

서버나 공용 DB는 없어요. 고른 가사·싱크·설정은 모두 브라우저(`chrome.storage.local`)에만 저장돼요.

## 설치 (개발자 모드)
1. 이 저장소를 내려받거나 릴리스의 zip을 풀어요.
2. `chrome://extensions` → 오른쪽 위 **개발자 모드** 켜기.
3. **압축해제된 확장 프로그램을 로드합니다** → 이 폴더 선택.
4. 툴바의 확장 아이콘을 누르면 사이드 패널이 열려요.

## 가사 출처
| 출처 | 쓰는 것 |
|---|---|
| [LRCLIB](https://lrclib.net) | 싱크 가사 (기본) |
| FLO | LRCLIB에 없는 곡의 일반 가사·곡 길이 |
| 보카로 가사 위키 / 나무위키 | 원문 + 번안 |
| 유튜브 설명란, 가사 사이트, 블로그 | 사용자가 주소로 지정했을 때 |
| 다음 검색 (선택) | 원제 찾기. 카카오 REST API 키를 직접 넣었을 때만 |

## 프리셋 파일 형식
```json
{
  "format": "songstudio-lyrics-preset",
  "version": 1,
  "name": "프리셋 이름",
  "songs": [
    {
      "title": "노래책 제목",
      "artist": "가수",
      "aliases": { "titles": ["원제"], "artists": ["원어 가수명"] },
      "lyrics": { "source": "lrclib", "id": 123 },
      "translation": { "source": "namu", "title": "나무위키 문서 제목" },
      "learnedTimes": [12.3, 15.8]
    }
  ]
}
```
- `lyrics.source`: `lrclib`(id) · `flo`(id) · `url`(url)
- `translation.source`: `namu`(title) · `vocaro`(path). `lyrics` 없이 `translation`만 있으면 그 문서의 원문+번안을 가사로 씀.
- 예시: [`presets/redlist-preset-all.json`](presets/redlist-preset-all.json)

변경 기록은 [CHANGELOG.md](CHANGELOG.md)에 있어요.
