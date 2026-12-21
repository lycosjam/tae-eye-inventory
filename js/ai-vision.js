/**
 * Google AI Studio (Gemini 표준 REST API) 실물 물품 사진 + 거래명세서 통합 판독 모듈
 * - 브라우저 CORS 호환 표준 generateContent 엔드포인트 사용 (커스텀 헤더 제거)
 * - API 키는 기기 localStorage에만 보관
 * - 의약품/의료기기 실물 박스·라벨 사진 및 거래명세서(납품서/송장) 단독 또는 교차 매칭 판독
 */
(function (global) {
  'use strict';

  const MAX_PHOTOS = 8;

  /**
   * 거래명세서 작은 글씨와 라벨을 선명하게 읽으면서 전송 용량 초과를 막는 리사이즈 압축
   * (최대 변 1800px / JPEG 0.86)
   */
  function compressImageToBase64(file, maxDim = 1800, quality = 0.86) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('이미지 파일을 읽지 못했어요.'));
      reader.onload = () => {
        const img = new Image();
        img.onerror = () => reject(new Error('이미지를 변환하지 못했어요. 갤럭시 고효율 사진(HEIF)이라면 JPG로 저장하거나 캡처 후 시도해 주세요.'));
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
          ctx.fillStyle = '#FFFFFF';
          ctx.fillRect(0, 0, w, h);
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

  function extractJsonText(raw) {
    const cleaned = String(raw || '')
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/```\s*$/i, '')
      .trim();
    if (!cleaned) return '';
    try {
      JSON.parse(cleaned);
      return cleaned;
    } catch (_) {
      const start = cleaned.indexOf('{');
      const end = cleaned.lastIndexOf('}');
      if (start !== -1 && end > start) {
        return cleaned.slice(start, end + 1);
      }
      return cleaned;
    }
  }

  async function callGenerateContent(model, apiKey, promptText, imageParts) {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

    let resp;
    try {
      resp = await fetch(endpoint, {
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
    } catch (netErr) {
      throw new Error('네트워크 연결에 실패했어요(Failed to fetch). 인터넷 연결이나 광고 차단기·사내 방화벽을 확인한 뒤 다시 시도해 주세요.');
    }

    if (!resp.ok) {
      let errMsg = `API 오류 (HTTP ${resp.status})`;
      try {
        const errJson = await resp.json();
        if (errJson && errJson.error && errJson.error.message) {
          errMsg = errJson.error.message;
        }
      } catch (_) {}

      const err = new Error(errMsg);
      err.status = resp.status;
      throw err;
    }

    return resp.json();
  }

  async function analyzePhotos(files, existingLots) {
    const apiKey = global.InventoryDB.getGeminiKey();
    if (!apiKey) {
      throw new Error('NO_API_KEY');
    }

    const selectedModel = global.InventoryDB.getGeminiModel() || 'gemini-3.5-flash-lite';
    const fileArr = Array.from(files || []).slice(0, MAX_PHOTOS);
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
      '모든 이미지를 종합적으로 정확히 판독해 재고 입고용 JSON 객체만 반환하세요.',
      '',
      '[병원에 이미 등록된 대표 품목 참고]',
      uniqueCatalog.length ? uniqueCatalog.join('\n') : '(등록된 품목 없음)',
      '',
      '[통합 판독 및 교차 매칭 규칙]',
      '1. 거래명세서(납품서/송장) 판독:',
      ' - 표의 각 품목 행에서 품목명(규격 포함), 수량, 단위, 제조번호(Lot/로트), 유효기간(EXP/사용기한), 제조사/공급처를 추출하세요.',
      ' - 합계, 소계, 부가세, 공급가액, 총액, 비고/안내 문구 행은 절대 품목으로 넣지 마세요.',
      '2. 실물 박스/라벨 사진 판독:',
      ' - 각 제품의 품목명, 표준코드(01/GTIN), 사용기한(17/EXP), 제조번호(10/LOT), 일련번호(21/SN), 수량을 추출하세요.',
      ' - 같은 로트의 박스가 여러 개 찍혔으면 일련번호(21/SN)를 serials 배열에 모두 넣고 qty에 실제 개수를 적으세요.',
      '3. 거래명세서 + 실물 사진이 함께 첨부된 경우 (중요 - 교차 매칭):',
      ' - 같은 입고 건의 거래명세서와 실물 제품 사진이라면 절대 중복 집계하지 말고 하나의 항목으로 합치세요.',
      ' - 거래명세서에서 정확한 한글 품목명·총 입고 수량·공급처 정보를 가져오고, 실물 사진에서 제조번호(Lot)·사용기한(EXP)·표준코드(01)·개별 일련번호(21/SN)를 보완하세요.',
      ' - 거래명세서에 적힌 수량과 실물 사진에서 확인되는 박스 개수가 다르면 거래명세서 수량을 qty로 우선 사용하되, note에 차이를 짧게 남기세요 (예: "명세서 10개 / 사진 3박스 확인").',
      '4. 형식 및 정확성 규칙:',
      ' - 표준코드(01)와 일련번호(21)의 앞자리 0은 절대 생략하지 말고 문자열로 보존하세요.',
      ' - 사용기한(expiryDate)은 반드시 YYYY-MM-DD 형식으로 맞추세요. 연-월만 있으면 해당 월의 말일(예: 2027-05 -> 2027-05-31)로 적으세요.',
      ' - 기존 등록 품목과 동일한 제품이면 가급적 기존 품목명·분류·보관위치를 그대로 사용하세요.',
      ' - 이미지에서 확인되지 않는 항목은 추측하지 말고 빈 문자열("") 또는 빈 배열([])로 두세요.',
      ' - 반드시 아래 스키마의 순수 JSON만 반환하세요 (설명 문장이나 마크다운 없이).',
      '',
      '{"items":[{"name":"품목명","standardCode":"0880...","lot":"제조번호","expiryDate":"YYYY-MM-DD","qty":1,"unit":"개","category":"주사제|의약품|소모품|검사시약|기타","manufacturer":"제조사","ingredient":"성분명","location":"냉장고|처치실","serials":["일련번호1"],"note":"추가정보(거래명세서 공급처, REF, MFG 등)"}]}'
    ].join('\n');

    // 선택 모델이 미지원/종료(404 또는 no longer available)일 때 자동으로 최신 모델로 폴백 재시도
    const fallbackChain = [selectedModel, 'gemini-3.5-flash-lite', 'gemini-4-hydrogen']
      .filter((m, idx, arr) => m && arr.indexOf(m) === idx);

    let json = null;
    let lastErr = null;
    for (const modelName of fallbackChain) {
      try {
        json = await callGenerateContent(modelName, apiKey, promptText, imageParts);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        const isModelUnavailable =
          err.status === 404 ||
          ((err.status === 400 || err.status === 403) && /no longer available|not found|not supported|deprecated/i.test(err.message || ''));
        if (isModelUnavailable) {
          continue;
        }
        break;
      }
    }

    if (lastErr) {
      if (lastErr.status === 400 || lastErr.status === 401 || lastErr.status === 403) {
        throw new Error(`API 키 또는 모델 권한 오류예요. [설정]에서 API 키와 모델을 확인해 주세요. (${lastErr.message})`);
      }
      if (lastErr.status === 429) {
        throw new Error('무료 사용량 분당 한도에 도달했어요. 30~60초 뒤 다시 시도하거나 설정에서 gemini-3.5-flash-lite 모델로 바꿔 보세요.');
      }
      throw lastErr;
    }

    const parts = json?.candidates?.[0]?.content?.parts || [];
    const rawText = parts.map(p => (typeof p.text === 'string' ? p.text : '')).join('').trim();
    if (!rawText) {
      throw new Error('AI가 사진에서 정보를 추출하지 못했어요. 글자가 선명하게 보이도록 다시 촬영해 주세요.');
    }

    const cleaned = extractJsonText(rawText);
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
