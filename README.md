# 태안과 재고·유통기한 관리 웹앱 (v2.0)

GitHub Pages + Firebase Firestore 기반의 실시간 안과 재고·유통기한(FEFO) 관리 웹앱입니다.

## 포함된 파일 구성
- `index.html` / `styles.css`: 토스 스타일 반응형 UI (PC 3열 / 태블릿 2열 / 모바일 1열)
- `js/firebase-config.js`: 병원 전체 PC 자동 연결용 Firebase 설정 파일
- `js/seed-data.js`: 기존 Google 시트 재고 5종 · 7로트 · 32건 초기 이관 데이터
- `js/db.js`: Firestore 실시간 동기화(`onSnapshot`) + 로컬 테스트 모드 + CSV/JSON 백업
- `js/gs1-parser.js`: GS1 2D(DataMatrix) 바코드 파서 + 텍스트 일괄 붙여넣기 파서
- `js/scanner.js`: 스마트폰 카메라 2D/1D 바코드 연속 스캐너 (비용 0원)
- `js/ai-vision.js`: Google AI Studio 무료 API 키 기반 박스 사진 자동 판독
- `js/app.js`: 메인 UI 컨트롤러, FEFO 차감/되돌리기, 발주 관리, PIN 잠금
- `firestore.rules`: Firestore 보안 규칙

## 빠른 시작 순서

### 1. GitHub Pages 배포
1. 새 GitHub 저장소(예: `tae-eye-inventory`)를 만들고 ZIP 압축을 푼 파일 전체를 업로드합니다.
2. 저장소 **Settings > Pages > Source**에서 `main` 브랜치 `/ (root)`를 선택해 배포합니다.
3. 생성된 `https://<아이디>.github.io/<저장소명>/` 주소를 병원 PC 즐겨찾기 및 스마트폰 홈 화면에 추가합니다.

### 2. Firebase Firestore 실시간 동기화 연결 (0원 Spark 요금제)
1. [Firebase 콘솔](https://console.firebase.google.com/)에서 프로젝트(기존 프로젝트 재사용 가능)의 **Firestore Database**를 엽니다.
2. **규칙(Rules)** 탭에 `firestore.rules` 내용을 추가(또는 기존 규칙에 `match /clinics/{clinicId}/{document=**}` 블록 병합)하고 게시합니다.
3. **프로젝트 설정 > 일반 > 내 앱(웹)**에서 `firebaseConfig` 값을 복사합니다.
4. `js/firebase-config.js`에 붙여넣고 커밋하면 **모든 병원 PC가 별도 설정 없이 자동 연결**됩니다. (또는 앱 우측 상단 `설정`에서 기기별로 붙여넣어 테스트할 수도 있습니다.)
5. 연결 후 앱의 **설정 > 기존 시트 초기 데이터(5종 · 7로트 · 32건) 가져오기** 버튼을 한 번 누르면 기존 시트 데이터가 그대로 Firestore에 올라갑니다.

### 3. 사진 AI 자동 인식 (선택, 0원 무료 티어)
1. [Google AI Studio](https://aistudio.google.com/apikey)에서 카드 등록 없이 무료 API 키를 발급받습니다.
2. 앱 우측 상단 **설정 > 2. 사진 AI 인식**에 키를 붙여넣고 저장합니다. (키는 현재 기기 브라우저에만 저장됩니다.)

### 4. 병원 공용 PIN 잠금
- **설정 > 3. 병원 공용 PIN 잠금**에서 4~6자리 숫자를 설정하면 모든 병원 PC와 모바일에 동일하게 적용됩니다.
