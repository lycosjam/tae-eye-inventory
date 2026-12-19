/**
 * GS1-128 / GS1 DataMatrix 바코드 파서 및 텍스트 일괄 파서
 * 지원:
 *  - GS1 괄호 표기: (01)08806238002616(17)280424(10)6RIQ03P21(21)6571887427937
 *  - GS1 raw 문자열 (FNC1/GS \x1d 포함 또는 미포함): ]d2010880623800261617280424106RIQ03P21\x1d216571887427937
 *  - 텍스트 일괄 붙여넣기 (슬래시/, 파이프|, 탭, 쉼표, JSON 배열)
 */
(function (global) {
  'use strict';

  const GS = String.fromCharCode(29); // ASCII 29 Group Separator

  function pad2(n) {
    return String(n).padStart(2, '0');
  }

  /**
   * YYMMDD -> YYYY-MM-DD (DD === '00'이면 해당 월 말일로 자동 변환)
   */
  function parseGs1Date(yymmdd) {
    if (!/^\d{6}$/.test(yymmdd)) return '';
    const yy = parseInt(yymmdd.slice(0, 2), 10);
    const mm = parseInt(yymmdd.slice(2, 4), 10);
    let dd = parseInt(yymmdd.slice(4, 6), 10);
    if (mm < 1 || mm > 12) return '';
    const year = yy >= 80 ? 1900 + yy : 2000 + yy;
    if (dd === 0) {
      dd = new Date(year, mm, 0).getDate(); // 해당 월의 마지막 날짜
    }
    return `${year}-${pad2(mm)}-${pad2(dd)}`;
  }

  function normalizeDateString(raw) {
    if (!raw) return '';
    const s = String(raw).trim();
    if (/^\d{4}[-./]\d{1,2}[-./]\d{1,2}$/.test(s)) {
      const parts = s.split(/[-./]/).map(Number);
      return `${parts[0]}-${pad2(parts[1])}-${pad2(parts[2])}`;
    }
    if (/^\d{4}[-./]\d{1,2}$/.test(s)) {
      const parts = s.split(/[-./]/).map(Number);
      const lastDay = new Date(parts[0], parts[1], 0).getDate();
      return `${parts[0]}-${pad2(parts[1])}-${pad2(lastDay)}`;
    }
    if (/^\d{8}$/.test(s)) {
      return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
    }
    if (/^\d{6}$/.test(s)) {
      return parseGs1Date(s);
    }
    return '';
  }

  /**
   * GS1 바코드 문자열 파싱
   * 반환: { isGs1, raw, standardCode, expiryDate, mfgDate, lot, serial }
   */
  function parseGS1(rawInput) {
    if (!rawInput) return { isGs1: false, raw: '' };
    let text = String(rawInput).trim();
    // Symbology identifier 제거 (]d2, ]C1, ]Q3, ]e0 등)
    text = text.replace(/^\][A-Za-z][0-9]/, '');
    // <GS>, [GS], {GS} 텍스트 표현을 실제 GS 제어문자로 정규화
    text = text.replace(/<GS>|\[GS\]|\{GS\}/gi, GS);

    const out = {
      isGs1: false,
      raw: rawInput,
      standardCode: '',
      expiryDate: '',
      mfgDate: '',
      lot: '',
      serial: ''
    };

    // 케이스 1: 괄호 표기 형식 (01)...(17)...(10)...(21)...
    if (/\(\d{2,4}\)/.test(text)) {
      const regex = /\((\d{2,4})\)([^(]+)/g;
      let match;
      let count = 0;
      while ((match = regex.exec(text)) !== null) {
        const ai = match[1];
        const val = match[2].replace(new RegExp(GS, 'g'), '').trim();
        count++;
        if (ai === '01' || ai === '02') out.standardCode = val;
        else if (ai === '17') out.expiryDate = parseGs1Date(val);
        else if (ai === '11') out.mfgDate = parseGs1Date(val);
        else if (ai === '10') out.lot = val;
        else if (ai === '21') out.serial = val;
      }
      if (count > 0 && (out.standardCode || out.lot || out.expiryDate || out.serial)) {
        out.isGs1 = true;
        return out;
      }
    }

    // 케이스 2: 14자리 EAN/GTIN 단독
    const cleanNoSpace = text.replace(/\s+/g, '');
    if (/^\d{13,14}$/.test(cleanNoSpace)) {
      out.isGs1 = true;
      out.standardCode = cleanNoSpace.length === 13 ? '0' + cleanNoSpace : cleanNoSpace;
      return out;
    }

    // 케이스 3: Raw GS1 연속 문자열 (01 + 14자리, 17 + 6자리, 11 + 6자리, 10 + 가변, 21 + 가변)
    if (/^(01\d{14}|17\d{6}|10|21)/.test(cleanNoSpace) && cleanNoSpace.length >= 16) {
      let i = 0;
      const len = cleanNoSpace.length;
      let parsedAny = false;

      while (i < len) {
        if (cleanNoSpace[i] === GS) {
          i++;
          continue;
        }
        const ai2 = cleanNoSpace.slice(i, i + 2);
        if ((ai2 === '01' || ai2 === '02') && i + 16 <= len && /^\d{14}$/.test(cleanNoSpace.slice(i + 2, i + 16))) {
          out.standardCode = cleanNoSpace.slice(i + 2, i + 16);
          i += 16;
          parsedAny = true;
        } else if (ai2 === '17' && i + 8 <= len && /^\d{6}$/.test(cleanNoSpace.slice(i + 2, i + 8))) {
          out.expiryDate = parseGs1Date(cleanNoSpace.slice(i + 2, i + 8));
          i += 8;
          parsedAny = true;
        } else if (ai2 === '11' && i + 8 <= len && /^\d{6}$/.test(cleanNoSpace.slice(i + 2, i + 8))) {
          out.mfgDate = parseGs1Date(cleanNoSpace.slice(i + 2, i + 8));
          i += 8;
          parsedAny = true;
        } else if (ai2 === '10' || ai2 === '21') {
          i += 2;
          const gsIdx = cleanNoSpace.indexOf(GS, i);
          let val = '';
          if (gsIdx !== -1) {
            val = cleanNoSpace.slice(i, gsIdx);
            i = gsIdx + 1;
          } else {
            // GS 구분자가 없는 스캐너 입력을 위한 휴리스틱:
            // 현재 AI가 10(Lot)이고 뒤에 21+일련번호(8~20자)나 17+YYMMDD가 붙어 있는 경우 분리 시도
            const rest = cleanNoSpace.slice(i);
            if (ai2 === '10' && !out.serial && rest.length > 14) {
              // 17YYMMDD 패턴 탐지
              const mExp = rest.match(/^([A-Za-z0-9\-]{3,14})(17\d{6})(.*)$/);
              if (mExp && parseGs1Date(mExp[2].slice(2))) {
                val = mExp[1];
                i += val.length;
              } else {
                // 끝에 21 + 10~16자리 숫자/영숫자 시리얼
                const mSn = rest.match(/^([A-Za-z0-9\-]{4,12})(21[A-Za-z0-9]{10,20})$/);
                if (mSn) {
                  val = mSn[1];
                  i += val.length;
                } else {
                  val = rest;
                  i = len;
                }
              }
            } else {
              val = rest;
              i = len;
            }
          }
          if (ai2 === '10' && !out.lot) out.lot = val;
          else if (ai2 === '21' && !out.serial) out.serial = val;
          parsedAny = true;
        } else {
          // 알 수 없는 AI는 다음 GS까지 스킵
          const nextGs = cleanNoSpace.indexOf(GS, i);
          if (nextGs === -1) break;
          i = nextGs + 1;
        }
      }

      if (parsedAny && (out.standardCode || out.lot || out.expiryDate || out.serial)) {
        out.isGs1 = true;
        return out;
      }
    }

    return out;
  }

  /**
   * 기존 카탈로그(lots)에서 표준코드 또는 품목명으로 메타데이터 자동 매칭
   */
  function matchCatalog(item, existingLots) {
    const lots = Array.isArray(existingLots) ? existingLots : [];
    const std = String(item.standardCode || '').trim();
    const name = String(item.name || '').trim().toLowerCase();

    let matched = null;
    if (std) {
      matched = lots.find(l => l.standardCode && String(l.standardCode).trim() === std);
    }
    if (!matched && name) {
      matched = lots.find(l => l.name && l.name.toLowerCase() === name)
        || lots.find(l => l.name && (l.name.toLowerCase().includes(name) || name.includes(l.name.toLowerCase().split(' ')[0])));
    }

    if (!matched) {
      return {
        name: item.name || (std ? `미등록 품목 (${std})` : '미확인 품목'),
        ingredient: item.ingredient || '',
        manufacturer: item.manufacturer || '',
        standardCode: std,
        category: item.category || '주사제',
        lot: item.lot || '',
        expiryDate: item.expiryDate || '',
        qty: Math.max(1, parseInt(item.qty, 10) || (Array.isArray(item.serials) && item.serials.length ? item.serials.length : 1)),
        unit: item.unit || '개',
        location: item.location || '냉장고',
        note: item.note || '',
        serials: Array.isArray(item.serials) ? item.serials : (item.serial ? [item.serial] : [])
      };
    }

    return {
      name: matched.name,
      ingredient: item.ingredient || matched.ingredient || '',
      manufacturer: item.manufacturer || matched.manufacturer || '',
      standardCode: std || matched.standardCode || '',
      category: item.category || matched.category || '주사제',
      lot: item.lot || '',
      expiryDate: item.expiryDate || '',
      qty: Math.max(1, parseInt(item.qty, 10) || (Array.isArray(item.serials) && item.serials.length ? item.serials.length : 1)),
      unit: item.unit || matched.unit || '개',
      location: item.location || matched.location || '냉장고',
      note: item.note || '',
      serials: Array.isArray(item.serials) ? item.serials : (item.serial ? [item.serial] : [])
    };
  }

  /**
   * 여러 건의 스캔/파싱 항목을 (품목명 + Lot + EXP) 기준으로 자동 병합
   */
  function groupIntakeItems(items) {
    const map = new Map();
    items.forEach(it => {
      const key = `${it.name}||${it.lot || ''}||${it.expiryDate || ''}`;
      if (!map.has(key)) {
        map.set(key, {
          ...it,
          serials: Array.isArray(it.serials) ? [...it.serials] : [],
          qty: Math.max(1, parseInt(it.qty, 10) || 1)
        });
      } else {
        const prev = map.get(key);
        const addSerials = Array.isArray(it.serials) ? it.serials : [];
        if (addSerials.length > 0) {
          addSerials.forEach(sn => {
            if (sn === '미입력' || !prev.serials.includes(sn)) {
              prev.serials.push(sn);
            }
          });
          prev.qty = Math.max(prev.qty + (parseInt(it.qty, 10) || addSerials.length), prev.serials.length);
        } else {
          prev.qty += Math.max(1, parseInt(it.qty, 10) || 1);
        }
        if (!prev.standardCode && it.standardCode) prev.standardCode = it.standardCode;
        if (!prev.manufacturer && it.manufacturer) prev.manufacturer = it.manufacturer;
      }
    });
    return Array.from(map.values());
  }

  /**
   * 텍스트 일괄 붙여넣기 파서
   * 지원 형식:
   *  1) JSON 배열 또는 { items: [...] }
   *  2) 줄별 GS1 바코드 문자열 (USB 스캐너 연속 입력)
   *  3) 구분자 줄 입력: 품목명 / 로트 / 유통기한 / 수량 / 일련번호(선택)  (구분자: /, |, \t, ,)
   */
  function parseBulkText(rawText, existingLots) {
    const trimmed = String(rawText || '').trim();
    if (!trimmed) return [];

    // 1) JSON 시도
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed);
        const arr = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.items) ? parsed.items : [parsed]);
        const normalized = arr.map(obj => matchCatalog({
          name: obj.name || obj.productName || obj['품목명'] || '',
          standardCode: obj.standardCode || obj.gtin || obj['표준코드'] || '',
          lot: obj.lot || obj['제조번호'] || obj['로트'] || '',
          expiryDate: normalizeDateString(obj.expiryDate || obj.exp || obj['사용기한'] || obj['유통기한'] || ''),
          qty: obj.qty || obj.quantity || obj['수량'] || 1,
          unit: obj.unit || obj['단위'] || '개',
          category: obj.category || obj['분류'] || '',
          manufacturer: obj.manufacturer || obj['제조사'] || '',
          ingredient: obj.ingredient || obj['성분명'] || '',
          location: obj.location || obj['보관위치'] || '',
          note: obj.note || obj['메모'] || '',
          serials: Array.isArray(obj.serials) ? obj.serials : (obj.serial ? [String(obj.serial)] : [])
        }, existingLots));
        return groupIntakeItems(normalized);
      } catch (e) {
        // JSON이 아니면 줄 단위 파서로 폴백
      }
    }

    const lines = trimmed.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const items = [];

    lines.forEach(line => {
      // 헤더 행 건너뛰기
      if (/^(품목명|제품명|name)[,\t/|]/i.test(line)) return;

      // 2) GS1 바코드인지 우선 확인
      const gs1 = parseGS1(line);
      if (gs1.isGs1 && (gs1.standardCode || gs1.lot || gs1.expiryDate)) {
        items.push(matchCatalog({
          standardCode: gs1.standardCode,
          lot: gs1.lot,
          expiryDate: gs1.expiryDate,
          qty: 1,
          serials: gs1.serial ? [gs1.serial] : [],
          note: gs1.mfgDate ? `MFG ${gs1.mfgDate}` : ''
        }, existingLots));
        return;
      }

      // 3) 구분자 분리 (탭 > 파이프 > 슬래시 > 쉼표)
      let delim = null;
      if (line.includes('\t')) delim = '\t';
      else if (line.includes('|')) delim = '|';
      else if (line.includes('/')) delim = '/';
      else if (line.includes(',')) delim = ',';

      const cols = delim ? line.split(delim).map(c => c.trim()).filter(c => c !== '') : [line];
      if (!cols.length) return;

      let name = '';
      let lot = '';
      let expiryDate = '';
      let qty = 1;
      let standardCode = '';
      let serials = [];
      let note = '';

      cols.forEach((col, idx) => {
        const clean = col.replace(/^(lot|로트|제조번호|exp|사용기한|유통기한|수량|표준코드|sn|일련번호)\s*[:：]?\s*/i, '').trim();
        const lower = col.toLowerCase();

        // 명시적 키워드 매칭
        if (/^(exp|사용기한|유통기한)/i.test(col)) {
          expiryDate = normalizeDateString(clean) || expiryDate;
          return;
        }
        if (/^(lot|로트|제조번호)/i.test(col)) {
          lot = clean;
          return;
        }
        if (/^(표준코드|gtin)/i.test(col)) {
          standardCode = clean;
          return;
        }
        if (/^(sn|일련번호)/i.test(col)) {
          serials.push(clean);
          return;
        }
        if (/^(수량)/i.test(col)) {
          const n = parseInt(clean.replace(/[^\d]/g, ''), 10);
          if (!isNaN(n) && n > 0) qty = n;
          return;
        }

        // 패턴 자동 추론
        if (idx === 0) {
          name = col;
          return;
        }
        if (!expiryDate && (/^\d{4}[-./]\d{1,2}([-./]\d{1,2})?$/.test(clean) || /^20\d{6}$/.test(clean))) {
          expiryDate = normalizeDateString(clean);
          return;
        }
        if (/^\d+\s*(개|병|박스|box|ea|팩|통|시린지)?$/i.test(clean) && parseInt(clean, 10) <= 500) {
          qty = Math.max(1, parseInt(clean, 10));
          return;
        }
        if (!standardCode && /^0\d{12,13}$/.test(clean)) {
          standardCode = clean;
          return;
        }
        if (!lot && /^[A-Za-z0-9\-]{4,16}$/.test(clean)) {
          lot = clean;
          return;
        }
        if (/^[A-Za-z0-9]{10,24}$/.test(clean)) {
          serials.push(clean);
          return;
        }
        note = note ? `${note} · ${col}` : col;
      });

      if (name || standardCode || lot) {
        items.push(matchCatalog({
          name,
          standardCode,
          lot,
          expiryDate,
          qty: serials.length > qty ? serials.length : qty,
          serials,
          note
        }, existingLots));
      }
    });

    return groupIntakeItems(items);
  }

  global.GS1Parser = {
    parseGS1,
    parseGs1Date,
    normalizeDateString,
    matchCatalog,
    groupIntakeItems,
    parseBulkText
  };
})(window);
