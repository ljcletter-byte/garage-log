/* 가족 공유(클라우드 동기화) 설정
   Supabase 프로젝트를 만든 뒤 아래 두 값을 채우세요. 방법은 README.md의 “가족 공유 설정”을 보세요.
   - supabaseUrl:     Project Settings → Data API → Project URL   (예: https://abcdefgh.supabase.co)
   - supabaseAnonKey: Project Settings → API Keys → Publishable key (sb_publishable_…)
                      또는 예전 방식의 anon public 키
   이 키는 공개되어도 되는 키입니다. 기록은 로그인한 가족만 읽고 쓸 수 있도록 데이터베이스 규칙(RLS)으로 보호됩니다.
   ※ secret / service_role 키는 절대 넣지 마세요.
   비워 두면 가족 공유 없이 이 기기에만 저장합니다.
   - kakaoJsKey: 카카오 developers → 내 애플리케이션 → 앱 키의 JavaScript 키 (주유소 찾기 지도)
                 등록한 사이트 도메인에서만 동작하므로 공개되어도 됩니다. REST API·Admin 키는 넣지 마세요.
                 비워 두면 공개 지도(OpenStreetMap) 목록으로 찾습니다.
   이 파일을 고친 뒤 다시 올릴 때는 sw.js의 VERSION 숫자도 올려 주세요. */
window.GARAGE_CONFIG = {
  supabaseUrl: 'https://kuuqgcofpzkoxxxswyfi.supabase.co',
  supabaseAnonKey: 'sb_publishable_nFMe6RpUnhWz3DINidaMqg_-UAJnovg',
  kakaoJsKey: 'f409ff90d7c6853ebc94aa80e3a3a14a',
};
