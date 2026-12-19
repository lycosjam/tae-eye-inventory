/**
 * Google AI Studio (Gemini 무료 API 키) 사진 자동 인식 모듈
 * - 브라우저에서 직접 Gemini REST API 호출 (API 키는 기기 localStorage에만 보관)
 * - 의약품/의료기기 박스 라벨 사진(단장 또는 여러 장)에서 품목명·표준코드·Lot·EXP·일련번호·수량 추출
 */
(function (global) {
  'use strict';

  function compressImageToBase64(file, maxDim = 1600, quality = 0.86) {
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

  async function analyzePhotos(files, existingLots) {
    const apiKey = global.InventoryDB.getGeminiKey();
    if (!apiKey) {
      throw new Error('NO_API_KEY');
    }

    const model = global.InventoryDB.getGeminiModel() || 'gemini-2.5-flash';
    const fileArr = Array.from(files || []).slice(0, 6);
    if (!fileArr.length) {
      throw new Error('분석할 사진을 선택해 주세요.');
    }

    const imageParts = [];
    for (const f of fileArr) {
      const compressed = await compressImageToBase64(f);
      imageParts.push({
        inlineData: {
          mimeType: compressed.mimeType,
          data: compressed.data
        }
      });
    }

    // 기존 등록 품목 컨텍스트 전달 -> 한국어 안과 품목명 정확도 향상
    const uniqueCatalog = [];
    const seen = new Set();
    (existingLots || []).forEach(l => {
      if (!seen.has(l.name)) {
        seen.add(l.name);
        uniqueCatalog.push(`- ${l.name} (표준코드: ${l.standardCode || '없음'}, 제조사: ${l.manufacturer || '-'}, 분류: ${l.category || '-'})`);
      }
    });

    const promptText = [
      '당신은 안과 병원(태안과)의 의약품·의료기기 재고 담당 AI입니다.',
      '첨부된 제품 박스/라벨 사진을 정확히 판독해 재고 입고용 JSON 배열만 반환하세요.',
      '',
      '[병원에 이미 등록된 대표 품목 참고]',
      uniqueCatalog.length ? uniqueCatalog.join('\n') : '(등록된 품목 없음)',
      '',
      '[판독 규칙]',
      '1. 사진에 같은 로트의 박스가 여러 개 보이면, 각 박스의 일련번호(AI 21 / SN)를 serials 배열에 모두 넣고 qty에 실제 박스 개수를 적으세요.',
      '2. 표준코드(01)와 일련번호(21)의 앞자리 0은 절대 생략하지 말고 문자열로 보존하세요.',
      '3. 사용기한(EXP)은 반드시 YYYY-MM-DD 형식으로 맞추세요. 연-월만 있으면 해당 월의 말일(예: 2027-05 -> 2027-05-31)로 적으세요.',
      '4. 기존 등록 품목과 동일한 제품이면 가급적 기존 품목명을 그대로 사용하세요.',
      '5. 사진에서 확인되지 않는 항목은 추측하지 말고 빈 문자열("")로 두세요.',
      '6. 반드시 아래 형식의 순수 JSON만 출력하세요 (마크다운 코드블록 없이).',
      '',
      '{"items":[{"name":"품목명","standardCode":"0880...","lot":"제조번호","expiryDate":"YYYY-MM-DD","qty":1,"unit":"개","category":"주사제|의약품|소모품|검사시약|기타","manufacturer":"제조사","ingredient":"성분명","location":"냉장고|처치실","serials":["일련번호1"],"note":"추가정보(REF, MFG 등)"}]}'
    ].join('\n');

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

    const resp = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [
          {
            role: 'user',
            parts: [{ text: promptText }, ...imageParts]
          }
        ],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: 'application/json'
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
      if (resp.status === 400 || resp.status === 403) {
        throw new Error('API 키가 올바르지 않거나 권한이 없습니다. [설정]에서 Google AI Studio API 키를 확인해 주세요.');
      }
      if (resp.status === 429) {
        throw new Error('무료 사용량 분당 한도에 도달했어요. 잠시(30~60초) 후 다시 시도하거나 설정에서 Flash-Lite 모델로 바꿔 보세요.');
      }
      throw new Error(errMsg);
    }

    const json = await resp.json();
    const rawText = json?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    if (!rawText) {
      throw new Error('AI가 사진에서 텍스트를 추출하지 못했어요. 라벨이 선명하게 보이도록 다시 찍어 주세요.');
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
      note: it.note || 'AI 사진 인식',
      serials: Array.isArray(it.serials) ? it.serials.map(String).filter(Boolean) : []
    }, existingLots));

    return global.GS1Parser.groupIntakeItems(normalized);
  }

  global.AIVision = {
    analyzePhotos
  };
})(window);
