/**
 * 태안과 재고·유통기한 관리 v2.0 — 통합 데이터 계층 (Firebase Firestore 실시간 + 로컬 폴백)
 *
 * 컬렉션 경로:
 *  - clinics/{clinicId}/lots
 *  - clinics/{clinicId}/serials
 *  - clinics/{clinicId}/orders
 *  - clinics/{clinicId}/meta/config (PIN 해시, 병원명)
 */
(function (global) {
  'use strict';

  const LS_FIREBASE_CFG = 'tae_inv_firebase_cfg_v2';
  const LS_LOCAL_DATA = 'tae_inv_local_db_v2';
  const LS_GEMINI_KEY = 'tae_inv_gemini_key_v2';
  const LS_GEMINI_MODEL = 'tae_inv_gemini_model_v2';
  const LS_PIN_UNLOCK_UNTIL = 'tae_inv_pin_unlock_until_v2';

  function pad2(n) { return String(n).padStart(2, '0'); }

  function todayStr() {
    const d = new Date();
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }

  function nowKoreanStr() {
    const d = new Date();
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function genId(prefix) {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  }

  function norm(val) {
    return val === null || val === undefined ? '' : String(val).trim();
  }

  async function hashPin(pin) {
    const str = `tae-eye-pin::${String(pin)}`;
    if (global.crypto && global.crypto.subtle && global.TextEncoder) {
      const buf = await global.crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
      return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, '0')).join('');
    }
    // file:// 환경 등 crypto.subtle 미지원 폴백 해시
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return 'fb_' + (h >>> 0).toString(16);
  }

  /**
   * 사용자가 Firebase 콘솔에서 복붙한 JS 객체 문자열이나 JSON 모두 안전하게 파싱
   */
  function parseFirebaseConfigInput(rawText) {
    const text = String(rawText || '').trim();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch (_) {
      // const firebaseConfig = { apiKey: "...", ... }; 형태 대응
      const match = text.match(/\{[\s\S]*\}/);
      if (!match) return null;
      const objStr = match[0]
        .replace(/\/\/.*$/gm, '')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/([{,]\s*)([A-Za-z0-9_]+)\s*:/g, '$1"$2":')
        .replace(/'([^']*)'/g, '"$1"')
        .replace(/,\s*}/g, '}');
      return JSON.parse(objStr);
    }
  }

  function isValidFirebaseConfig(cfg) {
    return !!(cfg && typeof cfg === 'object' && norm(cfg.apiKey) && norm(cfg.projectId));
  }

  function getStoredFirebaseConfig() {
    // 1순위: localStorage 오버라이드
    try {
      const saved = localStorage.getItem(LS_FIREBASE_CFG);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (isValidFirebaseConfig(parsed)) return parsed;
      }
    } catch (_) {}
    // 2순위: js/firebase-config.js 파일 설정
    const fileCfg = global.TAE_APP_CONFIG && global.TAE_APP_CONFIG.firebase;
    if (isValidFirebaseConfig(fileCfg)) return fileCfg;
    return null;
  }

  function saveFirebaseConfig(cfg) {
    if (!cfg) {
      localStorage.removeItem(LS_FIREBASE_CFG);
      return;
    }
    localStorage.setItem(LS_FIREBASE_CFG, JSON.stringify(cfg));
  }

  function getClinicId() {
    return (global.TAE_APP_CONFIG && global.TAE_APP_CONFIG.clinicId) || 'tae-eye';
  }

  function getGeminiKey() {
    return localStorage.getItem(LS_GEMINI_KEY) || '';
  }

  function setGeminiKey(key) {
    const clean = norm(key);
    if (!clean) localStorage.removeItem(LS_GEMINI_KEY);
    else localStorage.setItem(LS_GEMINI_KEY, clean);
  }

  const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';
  const ALLOWED_GEMINI_MODELS = new Set([
    'gemini-3.5-flash-lite',
    'gemini-4-hydrogen',
    'gemini-4-neon'
  ]);
  const LEGACY_GEMINI_MODEL_MAP = {
    'gemini-2.5-flash': 'gemini-3.5-flash-lite',
    'gemini-2.5-flash-lite': 'gemini-3.5-flash-lite',
    'gemini-2.5-pro': 'gemini-3.5-flash-lite',
    'gemini-2.0-flash': 'gemini-3.5-flash-lite'
  };

  function getGeminiModel() {
    const raw = norm(localStorage.getItem(LS_GEMINI_MODEL));
    if (!raw) return DEFAULT_GEMINI_MODEL;
    if (ALLOWED_GEMINI_MODELS.has(raw)) return raw;
    const migrated = LEGACY_GEMINI_MODEL_MAP[raw] || DEFAULT_GEMINI_MODEL;
    localStorage.setItem(LS_GEMINI_MODEL, migrated);
    return migrated;
  }

  function setGeminiModel(model) {
    const clean = norm(model);
    const next = ALLOWED_GEMINI_MODELS.has(clean) ? clean : DEFAULT_GEMINI_MODEL;
    localStorage.setItem(LS_GEMINI_MODEL, next);
  }

  function isPinUnlockedLocally() {
    const until = Number(localStorage.getItem(LS_PIN_UNLOCK_UNTIL) || '0');
    return Date.now() < until;
  }

  function setPinUnlockedLocally(days) {
    const ms = Math.max(0, Number(days || 0)) * 86400000;
    if (ms === 0) {
      // 현재 세션 동안만 허용 (sessionStorage)
      sessionStorage.setItem(LS_PIN_UNLOCK_UNTIL, '1');
      localStorage.removeItem(LS_PIN_UNLOCK_UNTIL);
    } else {
      localStorage.setItem(LS_PIN_UNLOCK_UNTIL, String(Date.now() + ms));
    }
  }

  function isPinSessionUnlocked() {
    return sessionStorage.getItem(LS_PIN_UNLOCK_UNTIL) === '1' || isPinUnlockedLocally();
  }

  function clearPinUnlock() {
    sessionStorage.removeItem(LS_PIN_UNLOCK_UNTIL);
    localStorage.removeItem(LS_PIN_UNLOCK_UNTIL);
  }

  // ===== 통합 스토어 =====
  const Store = {
    mode: 'local', // 'firestore' | 'local'
    db: null,
    unsubscribes: [],
    listeners: [],
    state: {
      lotsRaw: [],
      serialsRaw: [],
      ordersRaw: [],
      meta: { clinicName: '태안과', pinEnabled: false, pinHash: '' },
      updatedAt: ''
    },

    subscribe(fn) {
      this.listeners.push(fn);
      return () => {
        this.listeners = this.listeners.filter(f => f !== fn);
      };
    },

    emit() {
      this.state.updatedAt = nowKoreanStr();
      const snapshot = this.getSnapshot();
      this.listeners.forEach(fn => {
        try { fn(snapshot); } catch (e) { console.error(e); }
      });
    },

    /**
     * lots + serials 조인하여 프론트엔드에서 바로 쓸 수 있는 뷰 모델 반환
     */
    getSnapshot() {
      const serialsByLotId = {};
      const serialsByLotCode = {};

      this.state.serialsRaw.forEach(s => {
        if (s.lotId) {
          if (!serialsByLotId[s.lotId]) serialsByLotId[s.lotId] = [];
          serialsByLotId[s.lotId].push(s);
        }
        const key = `${s.productName || ''}||${s.lot || ''}`;
        if (!serialsByLotCode[key]) serialsByLotCode[key] = [];
        serialsByLotCode[key].push(s);
      });

      const lots = this.state.lotsRaw.map(l => {
        const key = `${l.name || ''}||${l.lot || ''}`;
        const list = serialsByLotId[l.id] || serialsByLotCode[key] || [];
        // 등록일/ID 순 정렬
        const sortedSerials = [...list].sort((a, b) => String(a.id).localeCompare(String(b.id)));
        const heldCount = sortedSerials.filter(s => s.status === '보유').length;
        return {
          ...l,
          qty: heldCount,
          serials: sortedSerials
        };
      });

      const rank = { '발주 중': 0, '입고 완료': 1, '취소': 2 };
      const orders = [...this.state.ordersRaw].sort((a, b) => {
        const ra = rank[a.status] !== undefined ? rank[a.status] : 9;
        const rb = rank[b.status] !== undefined ? rank[b.status] : 9;
        if (ra !== rb) return ra - rb;
        return (b.createdAt || 0) - (a.createdAt || 0);
      });

      return {
        mode: this.mode,
        clinicId: getClinicId(),
        lots,
        orders,
        meta: { ...this.state.meta },
        updatedAt: this.state.updatedAt || nowKoreanStr()
      };
    },

    colRef(name) {
      return this.db.collection('clinics').doc(getClinicId()).collection(name);
    },

    metaRef() {
      return this.db.collection('clinics').doc(getClinicId()).collection('meta').doc('config');
    },

    loadLocalState() {
      try {
        const raw = localStorage.getItem(LS_LOCAL_DATA);
        if (raw) {
          const parsed = JSON.parse(raw);
          this.state.lotsRaw = Array.isArray(parsed.lotsRaw) ? parsed.lotsRaw : [];
          this.state.serialsRaw = Array.isArray(parsed.serialsRaw) ? parsed.serialsRaw : [];
          this.state.ordersRaw = Array.isArray(parsed.ordersRaw) ? parsed.ordersRaw : [];
          this.state.meta = parsed.meta || { clinicName: '태안과', pinEnabled: false, pinHash: '' };
          return;
        }
      } catch (_) {}

      // 최초 로컬 실행 시 기존 시트 32건 시드 자동 탑재
      const seed = global.TAE_SEED_DATA || { lots: [], serials: [], orders: [] };
      this.state.lotsRaw = seed.lots.map(l => ({ ...l, createdAt: Date.now() }));
      this.state.serialsRaw = seed.serials.map(s => ({ ...s, createdAt: Date.now() }));
      this.state.ordersRaw = [];
      this.state.meta = { clinicName: '태안과', pinEnabled: false, pinHash: '' };
      this.saveLocalState();
    },

    saveLocalState() {
      if (this.mode !== 'local') return;
      localStorage.setItem(LS_LOCAL_DATA, JSON.stringify({
        lotsRaw: this.state.lotsRaw,
        serialsRaw: this.state.serialsRaw,
        ordersRaw: this.state.ordersRaw,
        meta: this.state.meta
      }));
    },

    disconnect() {
      this.unsubscribes.forEach(fn => { try { fn(); } catch (_) {} });
      this.unsubscribes = [];
      this.db = null;
    },

    async init() {
      this.disconnect();
      const cfg = getStoredFirebaseConfig();

      if (cfg && global.firebase) {
        try {
          let app;
          if (global.firebase.apps && global.firebase.apps.length > 0) {
            // 기존 앱과 projectId가 다르면 삭제 후 재초기화
            const existing = global.firebase.apps[0];
            if (existing.options && existing.options.projectId !== cfg.projectId) {
              await existing.delete();
              app = global.firebase.initializeApp(cfg);
            } else {
              app = existing;
            }
          } else {
            app = global.firebase.initializeApp(cfg);
          }

          this.db = global.firebase.firestore(app);
          this.mode = 'firestore';

          // 오프라인 캐시 활성화 시도 (다중 탭 안전)
          try {
            await this.db.enablePersistence({ synchronizeTabs: true });
          } catch (_) {}

          await this.attachRealtimeListeners();
          return { mode: 'firestore', ok: true };
        } catch (err) {
          console.error('Firestore 연결 실패, 로컬 모드로 폴백:', err);
          this.mode = 'local';
          this.loadLocalState();
          this.emit();
          return { mode: 'local', ok: false, error: err.message || String(err) };
        }
      }

      this.mode = 'local';
      this.loadLocalState();
      this.emit();
      return { mode: 'local', ok: true };
    },

    attachRealtimeListeners() {
      return new Promise((resolve, reject) => {
        let loadedCount = 0;
        let resolved = false;
        const checkReady = () => {
          loadedCount++;
          if (!resolved && loadedCount >= 4) {
            resolved = true;
            this.emit();
            resolve();
          } else if (resolved) {
            this.emit();
          }
        };

        const onErr = (err) => {
          console.error('Firestore listener error:', err);
          if (!resolved) {
            resolved = true;
            reject(err);
          }
        };

        this.unsubscribes.push(
          this.colRef('lots').onSnapshot(snap => {
            this.state.lotsRaw = snap.docs.map(d => ({ id: d.id, ...d.data() }));
            checkReady();
          }, onErr)
        );

        this.unsubscribes.push(
          this.colRef('serials').onSnapshot(snap => {
            this.state.serialsRaw = snap.docs.map(d => ({ id: d.id, ...d.data() }));
            checkReady();
          }, onErr)
        );

        this.unsubscribes.push(
          this.colRef('orders').onSnapshot(snap => {
            this.state.ordersRaw = snap.docs.map(d => ({ id: d.id, ...d.data() }));
            checkReady();
          }, onErr)
        );

        this.unsubscribes.push(
          this.metaRef().onSnapshot(doc => {
            if (doc.exists) {
              this.state.meta = { clinicName: '태안과', pinEnabled: false, pinHash: '', ...doc.data() };
            } else {
              this.state.meta = { clinicName: '태안과', pinEnabled: false, pinHash: '' };
            }
            checkReady();
          }, onErr)
        );
      });
    },

    // ===== 재고 핵심 액션 =====

    /**
     * FEFO 1개 차감 (가장 임박한 로트의 보유 일련번호 1건을 사용완료로 변경)
     */
    async deductFefoUnit(productName) {
      const snap = this.getSnapshot();
      const targetLots = snap.lots
        .filter(l => l.name === productName && l.qty > 0)
        .sort((a, b) => String(a.expiryDate || '9999-99-99').localeCompare(String(b.expiryDate || '9999-99-99')));

      if (!targetLots.length) {
        throw new Error('사용 처리할 보유 재고가 없습니다.');
      }

      let targetSerial = null;
      let targetLot = null;
      for (const lotObj of targetLots) {
        const held = (lotObj.serials || []).find(s => s.status === '보유');
        if (held) {
          targetSerial = held;
          targetLot = lotObj;
          break;
        }
      }

      if (!targetSerial) {
        throw new Error('보유 상태의 일련번호 행을 찾을 수 없습니다.');
      }

      const prevNote = norm(targetSerial.note);
      const newNote = prevNote ? `${prevNote} | ${nowKoreanStr()} 사용완료` : `${nowKoreanStr()} 사용완료`;

      if (this.mode === 'firestore') {
        await this.colRef('serials').doc(targetSerial.id).update({
          status: '사용완료',
          note: newNote,
          updatedAt: Date.now()
        });
      } else {
        const idx = this.state.serialsRaw.findIndex(s => s.id === targetSerial.id);
        if (idx !== -1) {
          this.state.serialsRaw[idx] = { ...this.state.serialsRaw[idx], status: '사용완료', note: newNote, updatedAt: Date.now() };
          this.saveLocalState();
          this.emit();
        }
      }

      return {
        ok: true,
        undoToken: {
          type: 'status_change',
          serialId: targetSerial.id,
          previousStatus: '보유',
          previousNote: prevNote,
          lot: targetLot.lot || '-',
          serial: targetSerial.serial || '미입력'
        }
      };
    },

    /**
     * 지정 로트에 1개 입고
     */
    async addUnitToLot(lotObj, serialCode, customNote) {
      const id = genId('sn');
      const record = {
        id,
        lotId: lotObj.id,
        registeredAt: todayStr(),
        productName: norm(lotObj.name),
        standardCode: norm(lotObj.standardCode),
        lot: norm(lotObj.lot),
        expiryDate: norm(lotObj.expiryDate),
        serial: norm(serialCode) || '미입력',
        status: '보유',
        note: norm(customNote) || `${nowKoreanStr()} 웹앱 입고(+1)`,
        createdAt: Date.now(),
        updatedAt: Date.now()
      };

      if (this.mode === 'firestore') {
        const { id: docId, ...data } = record;
        await this.colRef('serials').doc(docId).set(data);
      } else {
        this.state.serialsRaw.push(record);
        this.saveLocalState();
        this.emit();
      }

      return {
        ok: true,
        undoToken: {
          type: 'serial_added',
          serialId: id,
          lot: record.lot || '-'
        }
      };
    },

    /**
     * 되돌리기 (실제 DB 문서 복원/삭제)
     */
    async undoAction(token) {
      if (!token || !token.type) throw new Error('되돌릴 작업 정보가 없습니다.');

      if (token.type === 'status_change') {
        if (this.mode === 'firestore') {
          await this.colRef('serials').doc(token.serialId).update({
            status: token.previousStatus || '보유',
            note: token.previousNote || '',
            updatedAt: Date.now()
          });
        } else {
          const idx = this.state.serialsRaw.findIndex(s => s.id === token.serialId);
          if (idx !== -1) {
            this.state.serialsRaw[idx] = {
              ...this.state.serialsRaw[idx],
              status: token.previousStatus || '보유',
              note: token.previousNote || '',
              updatedAt: Date.now()
            };
            this.saveLocalState();
            this.emit();
          }
        }
      } else if (token.type === 'serial_added') {
        if (this.mode === 'firestore') {
          await this.colRef('serials').doc(token.serialId).delete();
        } else {
          this.state.serialsRaw = this.state.serialsRaw.filter(s => s.id !== token.serialId);
          this.saveLocalState();
          this.emit();
        }
      }
      return { ok: true };
    },

    /**
     * 개별 일련번호 상태 변경
     */
    async updateSerialStatus(serialId, newStatus) {
      const allowed = ['보유', '사용완료', '폐기'];
      if (!allowed.includes(newStatus)) throw new Error('유효하지 않은 상태입니다.');

      if (this.mode === 'firestore') {
        await this.colRef('serials').doc(serialId).update({
          status: newStatus,
          updatedAt: Date.now()
        });
      } else {
        const idx = this.state.serialsRaw.findIndex(s => s.id === serialId);
        if (idx !== -1) {
          this.state.serialsRaw[idx] = { ...this.state.serialsRaw[idx], status: newStatus, updatedAt: Date.now() };
          this.saveLocalState();
          this.emit();
        }
      }
      return { ok: true };
    },

    /**
     * 품목 안전재고(발주 기준) 업데이트
     */
    async updateSafetyStock(productName, safetyStock) {
      const val = Math.max(0, parseInt(safetyStock, 10) || 0);
      const targets = this.state.lotsRaw.filter(l => l.name === productName);
      if (!targets.length) throw new Error('품목을 찾을 수 없습니다.');

      if (this.mode === 'firestore') {
        const batch = this.db.batch();
        targets.forEach(t => {
          batch.update(this.colRef('lots').doc(t.id), { safetyStock: val, updatedAt: Date.now() });
        });
        await batch.commit();
      } else {
        this.state.lotsRaw = this.state.lotsRaw.map(l =>
          l.name === productName ? { ...l, safetyStock: val, updatedAt: Date.now() } : l
        );
        this.saveLocalState();
        this.emit();
      }
      return { ok: true };
    },

    /**
     * 품목 대표 썸네일 저장 또는 삭제 (dataUrl이 빈 문자열이면 삭제)
     */
    async updateProductThumbnail(productName, thumbnailDataUrl) {
      const targets = this.state.lotsRaw.filter(l => l.name === productName);
      if (!targets.length) throw new Error('품목을 찾을 수 없습니다.');
      const cleanThumb = norm(thumbnailDataUrl);

      if (this.mode === 'firestore') {
        const batch = this.db.batch();
        targets.forEach(t => {
          batch.update(this.colRef('lots').doc(t.id), { thumbnail: cleanThumb, updatedAt: Date.now() });
        });
        await batch.commit();
      } else {
        this.state.lotsRaw = this.state.lotsRaw.map(l =>
          l.name === productName ? { ...l, thumbnail: cleanThumb, updatedAt: Date.now() } : l
        );
        this.saveLocalState();
        this.emit();
      }
      return { ok: true };
    },

    /**
     * 단일 또는 다건 입고·신규 제품 등록
     * - 사용기한(EXP) 생략 허용
     * - 수량 0개(품목만 사전 등록) 허용
     * - 대표 썸네일(thumbnail) 및 안전재고/분류/단위 반영
     */
    async addLotsBatch(items, sourceTag) {
      if (!Array.isArray(items) || items.length === 0) {
        throw new Error('등록할 항목이 없습니다.');
      }

      const today = todayStr();
      const now = Date.now();
      let totalAddedUnits = 0;
      let totalNewLots = 0;

      // Firestore batch는 500 ops 한도 -> 안전하게 청크 처리
      const ops = [];
      const createdInBatch = new Map();

      for (const payload of items) {
        const name = norm(payload.name);
        const lotCode = norm(payload.lot);
        const exp = norm(payload.expiryDate);
        if (!name) {
          throw new Error('품목명은 필수입니다.');
        }

        const serialList = Array.isArray(payload.serials)
          ? payload.serials.map(norm).filter(Boolean)
          : [];
        const parsedQty = parseInt(payload.qty, 10);
        const rawQty = isNaN(parsedQty) ? (serialList.length || 1) : Math.max(0, parsedQty);
        const stdCode = norm(payload.standardCode);
        const incomingThumb = norm(payload.thumbnail);
        const hasExplicitSafety = payload.safetyStock !== undefined && payload.safetyStock !== '' && !isNaN(parseInt(payload.safetyStock, 10));
        const explicitSafety = hasExplicitSafety ? Math.max(0, parseInt(payload.safetyStock, 10)) : null;

        const batchKey = `${name}||${lotCode}||${exp}`;

        // 기존 동일 로트 검색 (품목명 + Lot + EXP 일치)
        let existingLot = createdInBatch.get(batchKey) || this.state.lotsRaw.find(
          l => l.name === name && norm(l.lot) === lotCode && norm(l.expiryDate) === exp
        );

        let lotId;
        if (existingLot) {
          lotId = existingLot.id;
          // 기존 로트에 대표 썸네일·안전재고·카테고리 등이 새로 지정되었으면 보완 반영
          const patchData = {};
          if (incomingThumb && !existingLot.thumbnail) {
            patchData.thumbnail = incomingThumb;
            existingLot.thumbnail = incomingThumb;
          }
          if (explicitSafety !== null && explicitSafety !== (existingLot.safetyStock || 0)) {
            patchData.safetyStock = explicitSafety;
            existingLot.safetyStock = explicitSafety;
          }
          if (Object.keys(patchData).length > 0 && !createdInBatch.has(batchKey)) {
            patchData.updatedAt = now;
            ops.push({ type: 'update', col: 'lots', id: lotId, data: patchData });
          }
        } else {
          lotId = genId('lot');
          // 같은 품목의 기존 메타데이터 상속
          const sameProd = this.state.lotsRaw.find(l => l.name === name);
          const inheritedThumb = incomingThumb || (sameProd ? norm(sameProd.thumbnail) : '');
          const finalSafety = explicitSafety !== null
            ? explicitSafety
            : (sameProd ? (sameProd.safetyStock || 0) : 0);

          const newLot = {
            id: lotId,
            name,
            ingredient: norm(payload.ingredient) || (sameProd ? norm(sameProd.ingredient) : ''),
            manufacturer: norm(payload.manufacturer) || (sameProd ? norm(sameProd.manufacturer) : ''),
            standardCode: stdCode || (sameProd ? norm(sameProd.standardCode) : ''),
            category: norm(payload.category) || (sameProd ? norm(sameProd.category) : '기타'),
            lot: lotCode,
            expiryDate: exp,
            unit: norm(payload.unit) || (sameProd ? norm(sameProd.unit) : '개'),
            safetyStock: finalSafety,
            location: norm(payload.location) || (sameProd ? norm(sameProd.location) : '냉장고'),
            thumbnail: inheritedThumb,
            note: norm(payload.note),
            createdAt: now,
            updatedAt: now
          };
          ops.push({ type: 'set', col: 'lots', id: lotId, data: newLot });
          createdInBatch.set(batchKey, newLot);
          totalNewLots++;
          existingLot = newLot;

          // 기존 품목에 썸네일이 없었는데 새 로트 입고 시 사진이 들어왔다면 기존 로트에도 썸네일 공유
          if (sameProd && incomingThumb && !sameProd.thumbnail) {
            ops.push({ type: 'update', col: 'lots', id: sameProd.id, data: { thumbnail: incomingThumb, updatedAt: now } });
          }
        }

        const unitCount = Math.max(rawQty, serialList.length);
        for (let i = 0; i < unitCount; i++) {
          const snId = genId('sn');
          const snVal = serialList[i] || '미입력';
          const snRecord = {
            id: snId,
            lotId,
            registeredAt: today,
            productName: name,
            standardCode: stdCode || existingLot.standardCode || '',
            lot: lotCode,
            expiryDate: exp,
            serial: snVal,
            status: '보유',
            note: norm(payload.note) || `${nowKoreanStr()} ${sourceTag || '웹앱 등록'}`,
            createdAt: now + i,
            updatedAt: now + i
          };
          ops.push({ type: 'set', col: 'serials', id: snId, data: snRecord });
          totalAddedUnits++;
        }
      }

      if (this.mode === 'firestore') {
        const CHUNK = 400;
        for (let i = 0; i < ops.length; i += CHUNK) {
          const batch = this.db.batch();
          ops.slice(i, i + CHUNK).forEach(op => {
            if (op.type === 'update') {
              batch.update(this.colRef(op.col).doc(op.id), op.data);
            } else {
              const { id, ...cleanData } = op.data;
              batch.set(this.colRef(op.col).doc(op.id), cleanData);
            }
          });
          await batch.commit();
        }
      } else {
        ops.forEach(op => {
          if (op.type === 'update' && op.col === 'lots') {
            this.state.lotsRaw = this.state.lotsRaw.map(l =>
              l.id === op.id ? { ...l, ...op.data } : l
            );
          } else if (op.col === 'lots') {
            this.state.lotsRaw.push(op.data);
          } else if (op.col === 'serials') {
            this.state.serialsRaw.push(op.data);
          }
        });
        this.saveLocalState();
        this.emit();
      }

      return { ok: true, totalAddedUnits, totalNewLots };
    },

    // ===== 발주 관리 =====

    async createOrder(payload) {
      const productName = norm(payload.productName);
      if (!productName) throw new Error('품목명은 필수입니다.');
      const id = genId('ord');
      const record = {
        id,
        orderDate: todayStr(),
        productName,
        qty: Math.max(1, parseInt(payload.qty, 10) || 1),
        unit: norm(payload.unit) || '개',
        lot: norm(payload.lot),
        expiryDate: norm(payload.expiryDate),
        supplier: norm(payload.supplier),
        status: '발주 중',
        receivedDate: '',
        note: norm(payload.note),
        createdAt: Date.now(),
        updatedAt: Date.now()
      };

      if (this.mode === 'firestore') {
        const { id: docId, ...data } = record;
        await this.colRef('orders').doc(docId).set(data);
      } else {
        this.state.ordersRaw.push(record);
        this.saveLocalState();
        this.emit();
      }
      return { ok: true, id };
    },

    async receiveOrder(orderId, payload) {
      const ord = this.state.ordersRaw.find(o => o.id === orderId);
      if (!ord) throw new Error('해당 발주 내역을 찾을 수 없습니다.');

      const receiveQty = Math.max(1, parseInt(payload.qty, 10) || ord.qty || 1);
      const lot = norm(payload.lot) || norm(ord.lot);
      const exp = norm(payload.expiryDate) || norm(ord.expiryDate);
      const note = norm(payload.note) || norm(ord.note);
      const serials = Array.isArray(payload.serials) ? payload.serials.map(norm).filter(Boolean) : [];

      // 사용기한(EXP)은 소모품 등에서 생략 가능

      // 1) 재고 및 일련번호 자동 반영
      await this.addLotsBatch([{
        name: ord.productName,
        lot,
        expiryDate: exp,
        qty: receiveQty,
        unit: ord.unit || '개',
        serials,
        note: note ? `${note} (발주 입고)` : '발주 입고 자동생성'
      }], '발주입고');

      // 2) 발주 상태 업데이트
      const updates = {
        qty: receiveQty,
        lot,
        expiryDate: exp,
        status: '입고 완료',
        receivedDate: todayStr(),
        note,
        updatedAt: Date.now()
      };

      if (this.mode === 'firestore') {
        await this.colRef('orders').doc(orderId).update(updates);
      } else {
        const idx = this.state.ordersRaw.findIndex(o => o.id === orderId);
        if (idx !== -1) {
          this.state.ordersRaw[idx] = { ...this.state.ordersRaw[idx], ...updates };
          this.saveLocalState();
          this.emit();
        }
      }

      return { ok: true, productName: ord.productName, qty: receiveQty };
    },

    async cancelOrder(orderId) {
      if (this.mode === 'firestore') {
        await this.colRef('orders').doc(orderId).update({
          status: '취소',
          updatedAt: Date.now()
        });
      } else {
        const idx = this.state.ordersRaw.findIndex(o => o.id === orderId);
        if (idx !== -1) {
          this.state.ordersRaw[idx] = { ...this.state.ordersRaw[idx], status: '취소', updatedAt: Date.now() };
          this.saveLocalState();
          this.emit();
        }
      }
      return { ok: true };
    },

    // ===== PIN 잠금 설정 =====

    async updatePinSetting(enabled, rawPin) {
      let pinHash = this.state.meta.pinHash || '';
      if (enabled) {
        if (rawPin) {
          if (!/^\d{4,6}$/.test(String(rawPin))) {
            throw new Error('PIN은 4~6자리 숫자로 입력해 주세요.');
          }
          pinHash = await hashPin(rawPin);
        } else if (!pinHash) {
          throw new Error('사용할 4~6자리 숫자 PIN을 입력해 주세요.');
        }
      }

      const nextMeta = {
        ...this.state.meta,
        clinicName: '태안과',
        pinEnabled: !!enabled,
        pinHash: enabled ? pinHash : '',
        updatedAt: Date.now()
      };

      if (this.mode === 'firestore') {
        await this.metaRef().set(nextMeta, { merge: true });
      } else {
        this.state.meta = nextMeta;
        this.saveLocalState();
        this.emit();
      }

      if (enabled) {
        // 설정한 현재 세션은 바로 잠기지 않도록 유지
        setPinUnlockedLocally(0);
      } else {
        clearPinUnlock();
      }
      return { ok: true };
    },

    async verifyPin(inputPin) {
      if (!this.state.meta.pinEnabled || !this.state.meta.pinHash) return true;
      const hashed = await hashPin(inputPin);
      return hashed === this.state.meta.pinHash;
    },

    // ===== 기존 시트 초기 데이터(5종 32건) 일괄 이관 =====

    async importSeedData() {
      const seed = global.TAE_SEED_DATA;
      if (!seed) throw new Error('초기 데이터 파일이 로드되지 않았습니다.');

      const existingLotIds = new Set(this.state.lotsRaw.map(l => l.id));
      const existingSnIds = new Set(this.state.serialsRaw.map(s => s.id));

      const newLots = seed.lots.filter(l => !existingLotIds.has(l.id));
      const newSerials = seed.serials.filter(s => !existingSnIds.has(s.id));

      if (!newLots.length && !newSerials.length) {
        return { ok: true, addedLots: 0, addedSerials: 0, alreadyImported: true };
      }

      const now = Date.now();
      if (this.mode === 'firestore') {
        const batch = this.db.batch();
        newLots.forEach(l => {
          const { id, ...data } = l;
          batch.set(this.colRef('lots').doc(id), { ...data, createdAt: now, updatedAt: now });
        });
        newSerials.forEach((s, idx) => {
          const { id, ...data } = s;
          batch.set(this.colRef('serials').doc(id), { ...data, createdAt: now + idx, updatedAt: now + idx });
        });
        await batch.commit();
      } else {
        newLots.forEach(l => this.state.lotsRaw.push({ ...l, createdAt: now, updatedAt: now }));
        newSerials.forEach((s, idx) => this.state.serialsRaw.push({ ...s, createdAt: now + idx, updatedAt: now + idx }));
        this.saveLocalState();
        this.emit();
      }

      return { ok: true, addedLots: newLots.length, addedSerials: newSerials.length, alreadyImported: false };
    },

    // ===== CSV / JSON 백업 =====

    exportCsv(type) {
      const snap = this.getSnapshot();
      const esc = (v, forceText) => {
        const s = v === null || v === undefined ? '' : String(v);
        if (forceText && s && s !== '미입력') {
          return `="${s.replace(/"/g, '""')}"`;
        }
        return `"${s.replace(/"/g, '""')}"`;
      };

      let rows = [];
      let filename = '';

      if (type === 'summary') {
        filename = `태안과_재고현황_${todayStr()}.csv`;
        rows.push(['품목명', '성분명', '제조사', '표준코드', '분류', '제조번호(Lot)', '사용기한(EXP)', '현재수량', '단위', '안전재고', '보관위치', '메모'].map(c => esc(c)).join(','));
        snap.lots.forEach(l => {
          rows.push([
            esc(l.name), esc(l.ingredient), esc(l.manufacturer), esc(l.standardCode, true),
            esc(l.category), esc(l.lot, true), esc(l.expiryDate), esc(l.qty),
            esc(l.unit), esc(l.safetyStock), esc(l.location), esc(l.note)
          ].join(','));
        });
      } else if (type === 'serials') {
        filename = `태안과_일련번호상세_${todayStr()}.csv`;
        rows.push(['등록일', '품목명', '표준코드', '제조번호(Lot)', '사용기한(EXP)', '일련번호', '상태', '비고'].map(c => esc(c)).join(','));
        this.state.serialsRaw.forEach(s => {
          rows.push([
            esc(s.registeredAt), esc(s.productName), esc(s.standardCode, true), esc(s.lot, true),
            esc(s.expiryDate), esc(s.serial, true), esc(s.status), esc(s.note)
          ].join(','));
        });
      } else {
        filename = `태안과_발주현황_${todayStr()}.csv`;
        rows.push(['발주일', '품목명', '발주수량', '단위', '제조번호(Lot)', '사용기한(EXP)', '공급처', '상태', '입고일', '메모'].map(c => esc(c)).join(','));
        snap.orders.forEach(o => {
          rows.push([
            esc(o.orderDate), esc(o.productName), esc(o.qty), esc(o.unit),
            esc(o.lot, true), esc(o.expiryDate), esc(o.supplier), esc(o.status),
            esc(o.receivedDate), esc(o.note)
          ].join(','));
        });
      }

      const blob = new Blob(['\uFEFF' + rows.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    },

    exportJsonBackup() {
      const data = {
        exportedAt: nowKoreanStr(),
        clinicId: getClinicId(),
        lots: this.state.lotsRaw,
        serials: this.state.serialsRaw,
        orders: this.state.ordersRaw
      };
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `태안과_전체백업_${todayStr()}.json`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  };

  global.InventoryDB = {
    Store,
    parseFirebaseConfigInput,
    isValidFirebaseConfig,
    getStoredFirebaseConfig,
    saveFirebaseConfig,
    getGeminiKey,
    setGeminiKey,
    getGeminiModel,
    setGeminiModel,
    isPinSessionUnlocked,
    setPinUnlockedLocally,
    clearPinUnlock,
    todayStr,
    nowKoreanStr
  };
})(window);
