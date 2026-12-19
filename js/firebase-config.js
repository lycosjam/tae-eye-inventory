/**
 * 태안과 재고·유통기한 관리 v2.0 — Firebase 연결 설정
 *
 * [병원 내 여러 PC에서 자동 연결하려면]
 * Firebase 콘솔(프로젝트 설정 > 일반 > 내 앱 > 웹 앱)에서 복사한
 * firebaseConfig 값을 아래에 붙여넣고 GitHub에 업로드하세요.
 *
 * 값을 비워 두면(기본값), 앱 내 [설정(⚙️)] 화면에서 직접 입력하거나
 * 즉시 테스트 가능한 [로컬 모드]로 실행됩니다.
 */
window.TAE_APP_CONFIG = {
  clinicName: '태안과',
  clinicId: 'tae-eye',
  version: 'v2.0',
  // 아래 firebase 객체에 본인 Firebase 프로젝트 설정을 넣으면 모든 병원 PC에서 즉시 연동됩니다.
  firebase: {
    apiKey: "AIzaSyBLelccgEhQCNFeVqMUg1EXAfgDGhmOyEo",
    authDomain: "tae-eye-inventory.firebaseapp.com",
    projectId: "tae-eye-inventory",
    storageBucket: "tae-eye-inventory.firebasestorage.app",
    messagingSenderId: "122147244886",
    appId: "1:122147244886:web:c31ae98b9d1013fe1aa4f7"
  }
};
