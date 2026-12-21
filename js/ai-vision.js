/**
 * Google AI Studio (Gemini v1 Interactions API) 실물 물품 사진 + 거래명세서 통합 판독 모듈
 * - 브라우저에서 직접 Gemini v1 Interactions API 호출 (API 키는 기기 localStorage에만 보관)
 * - 의약품/의료기기 실물 박스·라벨 사진 및 거래명세서(납품서/송장)를 단독 또는 함께 판독·교차 매칭
 */
(function (global) {
  'use strict';

  const INTERACTIONS_ENDPOINT = 'https://generativelanguage.googleapis.com/v1/interactions';
  const API_REVISION = '2026-05-20';
  const MAX_PHOTOS = 8;

  const RESPONSE_SCHEMA = {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string', description: '품목명 (규격/용량 포함)' },
            standardCode: { type: 'string', description: '표준코드(01/GTIN), 앞자리 0 보존' },
            lot: { type: 'string', description: '제조번호(Lot)' },
            expiryDate: { type: 'string', description: '사용기한 YYYY-MM-DD' },
            qty: { type: 'integer', description: '입고 수량 (1 이상 정수)' },
            unit: { type: 'string', description: '단위 (개, 박스, 병, 통, 팩, 시린지 등)' },
            category: { type: 'string', description: '주사제|의약품|소모품|검사시약|기타' },
            manufacturer: { type: 'string', description: '제조사 또는 공급처' },
            ingredient: { type: 'string', description: '성분명 또는 간단 설명' },
            location: { type: 'string', description: '보관위치 (냉장고|처치실 등)' },
            serials: {
              type: 'array',
              items: { type: 'string' },
              description: '개별 일련번호(21/SN) 목록, 앞자리 0 보존'
            },
            note: { type: 'string', description: '추가정보 (거래명세서 공급처, REF, MFG, 수량 차이 메모 등)' }
          },
          required: ['name', 'qty']
        }
      }
    },
    required: ['items']
  };

  /**
   * 거래명세서의 작은 글씨(표, 로트, 유효기간)까지 선명하게 읽히도록
   * 최대 변 2200px / JPEG 0.90 고화질로 리사이즈 압축
   */
  function compressImageToBase64(file, maxDim = 2200, quality = 0.90) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('이미지를 읽지 못했어요.'));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error('이미지 디코딩에 실패했어요.'));
        img.onload = () => {
          let w = img.width;
          let h = img.height;
          if (w > maxDim || h > maxDim) {
            if (w >= h) {
              h = Math.round((h * maxDim) / w);
              w = maxDim;
            } else {
              w = Math.round((w * maxDim) / h);
              h = maxDim;
            }
          }
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, w, h);
          const dataUrl = canvas.toDataURL('image/jpeg', quality);
          const base64 = dataUrl.split(',')[1];
          resolve({ mimeType: 'image/jpeg', data: base64 });
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  function extractOutputText(interactionJson) {
    if (interactionJson && typeof interactionJson.output_text === 'string' && interactionJson.output_text.trim()) {
      return interactionJson.output_text.trim();
    }
    const steps = Array.isArray(interactionJson?.steps) ? interactionJson.steps : [];
    const textChunks = [];
    for (const step of steps) {
      if (step && step.type === 'model_output' && Array.isArray(step.content)) {
        for (const block of step.content) {
          if (block && block.type === 'text' && typeof block.text === 'string') {
            textChunks.push(block.text);
          }
        }
      }
    }
    return textChunks.join('').trim();
  }

  async function analyzePhotos(files, existingLots) {
    const apiKey = global.InventoryDB.getGeminiKey();
    if (!apiKey) {
      throw new Error('NO_API_KEY');
    }

    const model = global.InventoryDB.getGeminiModel() || 'gemini-4-hydrogen';
    const fileArr = Array.from(files || []).slice(0, MAX_PHOTOS);
    if (!fileArr.length) {
      throw new Error('분석할 사진을 선택해 주세요.');
    }

    const imageInputs = [];
    for (const f of fileArr) {
      const compressed = await compressImageToBase64(f);
      imageInputs.push({
        type: 'image',
        mime_type: compressed.mimeType,
        data: compressed.data,
        resolution: 'high'
      });
    }

    // 기존 등록 품목 컨텍스트 전달 -> 한국어 안과 품목명/분류/보관위치 정확도 향상
    const uniqueCatalog = [];
    const seen = new Set();
    (existingLots || []).forEach(l => {
      if (!seen.has(l.name)) {
        seen.add(l.name);
        uniqueCatalog.push(`- ${l.name} (표준코드: ${l.standardCode || '없음'}, 제조사: ${l.manufacturer || '-'}, 분류: ${l.category || '-'}, 보관: ${l.location || '-'})`);
      }
    });

    const promptText = [
      '당신은 안과 병원(태안과)의 의약품·의료기기 재고 입고 담당 AI입니다.',
      '첨부된 사진은 (A) 실물 물품 박스/라벨 사진, (B) 거래명세서(납품서·송장), 또는 (A)+(B)가 함께 섞여 있을 수 있습니다.',
      '모든 이미지를 종합적으로 정확히 판독해 재고 입고용 JSON 객체({"items":[...]})만 반환하세요.',
      '',
      '[병원에 이미 등록된 대표 품목 참고]',
      uniqueCatalog.length ? uniqueCatalog.join('\n') : '(등록된 품목 없음)',
      '',
      '[통합 판독 및 교차 매칭 규칙]',
      '1. 거래명세서(납품서/송장) 판독:',
      '   - 표의 각 품목 행에서 품목명(규격 포함), 수량, 단위, 제조번호(Lot/로트), 유효기간(EXP/사용기한), 제조사/공급처를 추출하세요.',
      '   - 합계, 소계, 부가세, 공급가액, 총액, 비고/안내 문구 행은 절대 품목으로 넣지 마세요.',
      '2. 실물 박스/라벨 사진 판독:',
      '   - 각 제품의 품목명, 표준코드(01/GTIN), 사용기한(17/EXP), 제조번호(10/LOT), 일련번호(21/SN), 수량을 추출하세요.',
      '   - 같은 로트의 박스가 여러 개 찍혔으면 일련번호(21/SN)를 serials 배열에 모두 넣고 qty에 실제 개수를 적으세요.',
      '3. 거래명세서 + 실물 사진이 함께 첨부된 경우 (중요 - 교차 매칭):',
      '   - 같은 입고 건의 거래명세서와 실물 제품 사진이라면 절대 중복 집계하지 말고 하나의 항목으로 합치세요.',
      '   - 거래명세서에서 정확한 한글 품목명·총 입고 수량·공급처 정보를 가져오고, 실물 사진에서 제조번호(Lot)·사용기한(EXP)·표준코드(01)·개별 일련번호(21/SN)를 보완하세요.',
      '   - 거래명세서에 적힌 수량과 실물 사진에서 확인되는 박스 개수가 다르면 거래명세서 수량을 qty로 우선 사용하되, note에 차이를 짧게 남기세요 (예: "명세서 10개 / 사진 3박스 확인").',
      '4. 형식 및 정확성 규칙:',
      '   - 표준코드(01)와 일련번호(21)의 앞자리 0은 절대 생략하지 말고 문자열로 보존하세요.',
      '   - 사용기한(expiryDate)은 반드시 YYYY-MM-DD 형식으로 맞추세요. 연-월만 있으면 해당 월의 말일(예: 2027-05 -> 2027-05-31)로 적으세요.',
      '   - 기존 등록 품목과 동일한 제품이면 가급적 기존 품목명·분류·보관위치를 그대로 사용하세요.',
      '   - 이미지에서 확인되지 않는 항목은 추측하지 말고 빈 문자열("") 또는 빈 배열([])로 두세요.'
    ].join('\n');

    const resp = await fetch(INTERACTIONS_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
        'Api-Revision': API_REVISION
      },
      body: JSON.stringify({
        model,
        store: false,
        input: [
          ...imageInputs,
          { type: 'text', text: promptText }
        ],
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: RESPONSE_SCHEMA
        }
      })
    });

    if (!resp.ok) {
      let errMsg = `API 오류 (HTTP ${resp.status})`;
      try {
        const errJson = await resp.json();
        if (errJson && errJson.error && errJson.error.message) {
          errMsg = errJson.error.message;
        }
      } catch (_) {}
      if (resp.status === 400 || resp.status === 401 || resp.status === 403) {
        throw new Error(`API 키 또는 모델 권한 오류입니다. (${errMsg})`);
      }
      if (resp.status === 429) {
        throw new Error('사용량 한도에 도달했어요. 잠시(30~60초) 후 다시 시도하거나 설정에서 gemini-3.5-flash-lite 모델로 바꿔 보세요.');
      }
      throw new Error(errMsg);
    }

    const json = await resp.json();
    const rawText = extractOutputText(json);
    if (!rawText) {
      throw new Error('AI가 사진에서 정보를 추출하지 못했어요. 글자가 선명하게 보이도록 다시 촬영해 주세요.');
    }

    const cleaned = rawText.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
    const parsed = JSON.parse(cleaned);
    const rawItems = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.items) ? parsed.items : []);

    const normalized = rawItems.map(it => global.GS1Parser.matchCatalog({
      name: it.name || '',
      standardCode: it.standardCode || '',
      lot: it.lot || '',
      expiryDate: global.GS1Parser.normalizeDateString(it.expiryDate || ''),
      qty: it.qty || (Array.isArray(it.serials) && it.serials.length ? it.serials.length : 1),
      unit: it.unit || '개',
      category: it.category || '',
      manufacturer: it.manufacturer || '',
      ingredient: it.ingredient || '',
      location: it.location || '',
      note: it.note || 'AI 사진·명세서 인식',
      serials: Array.isArray(it.serials) ? it.serials.map(String).filter(Boolean) : []
    }, existingLots));

    return global.GS1Parser.groupIntakeItems(normalized);
  }

  global.AIVision = {
    analyzePhotos,
    MAX_PHOTOS
  };
})(window);
