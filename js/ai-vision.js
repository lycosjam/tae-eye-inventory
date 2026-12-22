/**
 * Google AI Studio (Gemini 표준 REST API) 실물 물품 사진 + 거래명세서 통합 판독 모듈
 * - 503 서버 혼잡 / 일시 오류 시 자동 재시도 및 다른 모델로 자동 우회
 * - 제조사가 달라도 기존 등록 품목 중 가장 비슷한 품목명으로 자동 매칭 (예: 1cc 주사기)
 * - API 키는 기기 localStorage에만 보관
 */
(function (global) {
  'use strict';

  const MAX_PHOTOS = 8;

  function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  /**
   * 거래명세서 작은 글씨와 라벨을 선명하게 읽으면서 전송 용량 초과를 막는 리사이즈 압축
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


  /**
   * Firestore 무료 요금제에 부담 없이 저장할 경량 대표 썸네일 생성 (최대 280px, JPEG ~10~15KB)
   * 원본 비율을 보존해 확대 보기 시 라벨이 잘리지 않도록 함
   */
  function createThumbnailDataUrl(file, maxDim = 280, quality = 0.72) {
    return compressImageToBase64(file, maxDim, quality).then(
      ({ mimeType, data }) => `data:${mimeType};base64,${data}`
    );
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

  function isTransientOverloadError(err) {
    const st = err && err.status;
    const msg = (err && err.message) || '';
    return (
      st === 503 || st === 500 || st === 502 || st === 504 || st === 429 ||
      /high demand|overloaded|temporarily|unavailable|try again later|rate limit|resource_exhausted/i.test(msg)
    );
  }

  function isModelUnavailableError(err) {
    const st = err && err.status;
    const msg = (err && err.message) || '';
    return (
      st === 404 ||
      ((st === 400 || st === 403) && /no longer available|not found|not supported|deprecated/i.test(msg))
    );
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
      const err = new Error('네트워크 연결에 실패했어요(Failed to fetch). 인터넷 연결이나 광고 차단기·사내 방화벽을 확인한 뒤 다시 시도해 주세요.');
      err.status = 0;
      throw err;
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

  async function analyzePhotos(files, existingLots, onProgress) {
    const report = (msg) => {
      if (typeof onProgress === 'function') {
        try { onProgress(msg); } catch (_) {}
      }
    };

    const apiKey = global.InventoryDB.getGeminiKey();
    if (!apiKey) {
      throw new Error('NO_API_KEY');
    }

    const selectedModel = global.InventoryDB.getGeminiModel() || 'gemini-3.5-flash-lite';
    const fileArr = Array.from(files || []).slice(0, MAX_PHOTOS);
    if (!fileArr.length) {
      throw new Error('분석할 사진을 선택해 주세요.');
    }

    report(`사진 ${fileArr.length}장을 최적화하는 중...`);
    const imageParts = [];
    const thumbDataUrls = [];
    for (const f of fileArr) {
      const compressed = await compressImageToBase64(f);
      imageParts.push({
        inlineData: {
          mimeType: compressed.mimeType,
          data: compressed.data
        }
      });
      try {
        const thumbUrl = await createThumbnailDataUrl(f, 280, 0.72);
        thumbDataUrls.push(thumbUrl);
      } catch (_) {
        thumbDataUrls.push('');
      }
    }

    // 기존 등록 품목 컨텍스트 전달 -> 제조사가 달라도 가장 비슷한 기존 품목명으로 자동 매칭
    const uniqueCatalog = [];
    const seen = new Set();
    (existingLots || []).forEach(l => {
      if (l && l.name && !seen.has(l.name)) {
        seen.add(l.name);
        uniqueCatalog.push(`- ${l.name} (표준코드: ${l.standardCode || '없음'}, 제조사: ${l.manufacturer || '-'}, 분류: ${l.category || '-'}, 보관: ${l.location || '-'})`);
      }
    });

    const promptText = [
      '당신은 안과 병원(태안과)의 의약품·의료기기 재고 입고 담당 AI입니다.',
      '첨부된 사진은 (A) 실물 물품 박스/라벨 사진, (B) 거래명세서(납품서·송장), 또는 (A)+(B)가 함께 섞여 있을 수 있습니다.',
      '모든 이미지를 종합적으로 정확히 판독해 재고 입고용 JSON 객체만 반환하세요.',
      '',
      '[병원에 이미 등록된 대표 품목 목록 (매칭 최우선 기준)]',
      uniqueCatalog.length ? uniqueCatalog.join('\n') : '(등록된 품목 없음)',
      '',
      '[통합 판독 및 교차 매칭 규칙]',
      '1. 제조사 무관 기존 품목명 자동 매칭 (매우 중요):',
      ' - 입고된 물품의 제조사나 브랜드가 기존과 다르더라도, 용도와 핵심 규격(예: 1cc/1mL 주사기, 30G 바늘, 멸균 거즈 등)이 동일하면 반드시 위 [병원에 이미 등록된 대표 품목 목록]에서 가장 비슷한 기존 품목명을 `name`에 그대로 선택하세요.',
      ' - 예: 목록에 "1cc 주사기"가 있고 사진에 "신창메디칼 일회용 주사기 1mL" 또는 "BD 1.0mL Syringe"가 찍혔으면, `name`은 "1cc 주사기"로 통일하고 `detectedName`에 사진 속 실제 제품명("신창메디칼 일회용 주사기 1mL")을, `manufacturer`에 사진 속 실제 제조사("신창메디칼")를 적으세요.',
      ' - 1cc와 1mL(1.0ml)는 동일한 규격으로 취급하세요.',
      ' - 단, 용량·게이지 등 핵심 규격이 명확히 다르면(예: 1cc 주사기 vs 3cc 주사기, 23G vs 30G) 절대 기존 품목에 억지로 합치지 말고 사진에 적힌 새 품목명을 `name`에 적으세요.',
      '2. 거래명세서(납품서/송장) 판독:',
      ' - 표의 각 품목 행에서 품목명(규격 포함), 수량, 단위, 제조번호(Lot/로트), 유효기간(EXP/사용기한), 제조사/공급처를 추출하세요.',
      ' - 합계, 소계, 부가세, 공급가액, 총액, 비고/안내 문구 행은 절대 품목으로 넣지 마세요.',
      '3. 실물 박스/라벨 사진 판독:',
      ' - 각 제품의 품목명, 표준코드(01/GTIN), 사용기한(17/EXP), 제조번호(10/LOT), 일련번호(21/SN), 수량을 추출하세요.',
      ' - 같은 로트의 박스가 여러 개 찍혔으면 일련번호(21/SN)를 serials 배열에 모두 넣고 qty에 실제 개수를 적으세요.',
      '4. 거래명세서 + 실물 사진이 함께 첨부된 경우 (교차 매칭):',
      ' - 같은 입고 건의 거래명세서와 실물 제품 사진이라면 중복 집계하지 말고 하나의 항목으로 합치세요.',
      ' - 거래명세서에서 한글 품목명·총 수량·공급처를 가져오고, 실물 사진에서 Lot·EXP·표준코드(01)·일련번호(21/SN)를 보완하세요.',
      ' - 명세서 수량과 사진 박스 개수가 다르면 명세서 수량을 qty로 우선 쓰되 note에 차이를 짧게 남기세요.',
      '5. 신규 제품 사진 등록 및 대표 이미지 선택(photoIndex):',
      ' - 목록에 없는 새 제품이라면 안과 병원에서 알아보기 쉬운 깔끔한 한글/영문 품목명과 적절한 분류(주사제/의약품/소모품/검사시약/기타), 단위(개/박스/통/병 등), 보관위치(냉장고/처치실/진료실/창고)를 추천해 채워 주세요.',
      ' - 첨부된 이미지들은 0번부터 순서대로 번호가 매겨져 있습니다. 각 품목의 실물 박스·제품 모습이 가장 잘 찍힌 이미지 번호를 `photoIndex`(정수, 0부터 시작)에 넣으세요. 거래명세서 종이만 찍혀 실물 제품 사진이 없으면 `-1`로 적으세요.',
      ' - 유통기한이 표기되지 않았거나 가려진 일반 소모품·사전등록용 사진이라면 `expiryDate`를 억지로 추측하지 말고 빈 문자열("")로 두세요.',
      '6. 형식 및 정확성 규칙:',
      ' - 표준코드(01)와 일련번호(21)의 앞자리 0은 절대 생략하지 말고 문자열로 보존하세요.',
      ' - 사용기한(expiryDate)이 보이면 반드시 YYYY-MM-DD 형식으로 맞추세요. 연-월만 있으면 해당 월 말일(예: 2027-05 -> 2027-05-31)로 적으세요.',
      ' - 확인되지 않는 항목은 추측하지 말고 빈 문자열("") 또는 빈 배열([])로 두세요.',
      ' - 반드시 아래 스키마의 순수 JSON만 반환하세요 (설명 문장이나 마크다운 없이).',
      '',
      '{"items":[{"name":"기존 목록과 매칭된 품목명 또는 새 품목명","detectedName":"사진에 인쇄된 원래 제품명","photoIndex":0,"standardCode":"0880...","lot":"제조번호","expiryDate":"YYYY-MM-DD 또는 빈문자열","qty":1,"unit":"개","category":"주사제|의약품|소모품|검사시약|기타","manufacturer":"사진 속 실제 제조사","ingredient":"성분명","location":"냉장고|처치실","serials":["일련번호1"],"note":"추가정보(공급처, REF, MFG 등)"}]}'
    ].join('\n');

    // 선택 모델 -> 무료/균형 모델 순으로 자동 우회 체인 구성
    const fallbackChain = [selectedModel, 'gemini-3.5-flash-lite', 'gemini-4-hydrogen']
      .filter((m, idx, arr) => m && arr.indexOf(m) === idx);

    let json = null;
    let lastErr = null;
    let usedModel = selectedModel;
    let retried = false;

    for (let mIdx = 0; mIdx < fallbackChain.length; mIdx++) {
      const modelName = fallbackChain[mIdx];
      const maxAttempts = 2; // 모델당 혼잡 시 1회 자동 재시도 후 다음 모델로 우회

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        if (mIdx === 0 && attempt === 1) {
          report(`AI가 사진·명세서를 판독하고 있어요 (${modelName})...`);
        } else if (attempt > 1) {
          retried = true;
          const waitSec = 2.2 * (attempt - 1);
          report(`서버 혼잡 감지 — ${waitSec.toFixed(0)}초 후 자동 재시도 중 (${modelName})...`);
          await sleep(waitSec * 1000);
          report(`자동 재시도 판독 중 (${modelName})...`);
        } else {
          retried = true;
          report(`서버 혼잡으로 ${modelName} 모델로 자동 우회 판독 중...`);
          await sleep(600);
        }

        try {
          json = await callGenerateContent(modelName, apiKey, promptText, imageParts);
          usedModel = modelName;
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          if (isModelUnavailableError(err)) {
            // 모델 미지원/종료 -> 즉시 다음 모델로 우회
            break;
          }
          if (isTransientOverloadError(err)) {
            // 503/429 일시 혼잡 -> 같은 모델 1회 재시도 후 다음 모델로 자동 우회
            continue;
          }
          // 인증 오류(401/403)나 잘못된 요청 등 비재시도 오류 -> 즉시 중단
          break;
        }
      }

      if (!lastErr) break;
      if (!isTransientOverloadError(lastErr) && !isModelUnavailableError(lastErr)) {
        break;
      }
    }

    if (lastErr) {
      if (isTransientOverloadError(lastErr)) {
        throw new Error(`자동 재시도 및 모델 우회까지 시도했지만 현재 구글 AI 서버가 일시적으로 혼잡해요. 15~30초 뒤 한 번 더 눌러 주세요. (${lastErr.message})`);
      }
      if (lastErr.status === 400 || lastErr.status === 401 || lastErr.status === 403) {
        throw new Error(`API 키 또는 모델 권한 오류예요. [설정]에서 API 키와 모델을 확인해 주세요. (${lastErr.message})`);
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

    const normalized = rawItems.map(it => {
      const pIdx = Number.isInteger(it.photoIndex)
        ? it.photoIndex
        : (typeof it.photoIndex === 'string' && /^\d+$/.test(it.photoIndex) ? parseInt(it.photoIndex, 10) : (thumbDataUrls.length === 1 ? 0 : -1));
      const matchedThumb = (pIdx >= 0 && pIdx < thumbDataUrls.length) ? thumbDataUrls[pIdx] : '';
      const parsedQty = parseInt(it.qty, 10);
      const safeQty = !isNaN(parsedQty) ? Math.max(0, parsedQty) : (Array.isArray(it.serials) && it.serials.length ? it.serials.length : 1);

      return global.GS1Parser.matchCatalog({
        name: it.name || '',
        detectedName: it.detectedName || it.name || '',
        photoIndex: pIdx,
        thumbnail: matchedThumb,
        standardCode: it.standardCode || '',
        lot: it.lot || '',
        expiryDate: global.GS1Parser.normalizeDateString(it.expiryDate || ''),
        qty: safeQty,
        unit: it.unit || '개',
        category: it.category || '',
        manufacturer: it.manufacturer || '',
        ingredient: it.ingredient || '',
        location: it.location || '',
        note: it.note || 'AI 사진·명세서 인식',
        serials: Array.isArray(it.serials) ? it.serials.map(String).filter(Boolean) : []
      }, existingLots);
    });

    const grouped = global.GS1Parser.groupIntakeItems(normalized);
    grouped._thumbnails = thumbDataUrls.filter(Boolean);
    grouped._meta = {
      usedModel,
      fallbackUsed: usedModel !== selectedModel,
      retried
    };
    return grouped;
  }

  global.AIVision = {
    analyzePhotos,
    createThumbnailDataUrl,
    MAX_PHOTOS
  };
})(window);
