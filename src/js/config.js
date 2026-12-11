// ─────────────────────────────────────────────────────────────
// 리드노트 설정 파일
// 구글 클라우드 콘솔에서 만든 OAuth 클라이언트 ID를 아래에 넣어 주세요.
// (설정 방법은 SETUP-가이드.md 참고)
// ─────────────────────────────────────────────────────────────
export const CONFIG = {
  appName: '리드노트',
  version: '1.0.0',

  // 웹(아이패드·휴대폰) 로그인용: "웹 애플리케이션" 유형 클라이언트 ID
  googleWebClientId: 'YOUR_WEB_CLIENT_ID.apps.googleusercontent.com',

  // 맥 앱 로그인용 값은 electron/google-desktop.json 에 넣습니다.

  // 구글 드라이브에 만들어질 폴더 이름
  driveFolderName: '리드노트',

  // 자동 동기화 주기 (초)
  syncIntervalSec: 60,
};
