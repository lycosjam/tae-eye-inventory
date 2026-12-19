/**
 * 카메라 GS1 2D/1D 바코드 연속 스캐너 (비용 0원)
 * - 브라우저 내장 BarcodeDetector 우선 사용 (안드로이드 크롬 초고속 인식)
 * - 미지원 환경(iOS Safari 등)에서는 html5-qrcode 라이브러리 자동 폴백
 */
(function (global) {
  'use strict';

  let active = false;
  let stream = null;
  let rafId = null;
  let html5Scanner = null;
  let lastText = '';
  let lastTime = 0;

  function playBeep() {
    try {
      const AudioCtx = global.AudioContext || global.webkitAudioContext;
      if (!AudioCtx) return;
      const ctx = new AudioCtx();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = 1180;
      gain.gain.value = 0.08;
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.08);
      setTimeout(() => ctx.close(), 160);
    } catch (_) {}
    if (navigator.vibrate) {
      try { navigator.vibrate(45); } catch (_) {}
    }
  }

  function handleDecoded(rawText, onDetect) {
    const now = Date.now();
    // 같은 바코드 연속 오인식 방지 (1.6초 쿨다운)
    if (rawText === lastText && now - lastTime < 1600) return;
    lastText = rawText;
    lastTime = now;
    playBeep();
    if (typeof onDetect === 'function') onDetect(rawText);
  }

  async function stop() {
    active = false;
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (stream) {
      stream.getTracks().forEach(t => { try { t.stop(); } catch (_) {} });
      stream = null;
    }
    if (html5Scanner) {
      try {
        if (html5Scanner.isScanning) await html5Scanner.stop();
        html5Scanner.clear();
      } catch (_) {}
      html5Scanner = null;
    }
  }

  async function start(containerId, onDetect, onError) {
    await stop();
    const container = document.getElementById(containerId);
    if (!container) return;

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      if (onError) onError('이 브라우저에서는 카메라를 사용할 수 없어요. HTTPS(GitHub Pages) 주소로 접속했는지 확인해 주세요.');
      return;
    }

    // 1) html5-qrcode가 로드되어 있으면 DataMatrix + QR + Code128 통합 지원으로 가장 안정적
    if (typeof global.Html5Qrcode !== 'undefined') {
      try {
        container.innerHTML = '';
        html5Scanner = new global.Html5Qrcode(containerId, {
          formatsToSupport: [
            global.Html5QrcodeSupportedFormats.DATA_MATRIX,
            global.Html5QrcodeSupportedFormats.QR_CODE,
            global.Html5QrcodeSupportedFormats.CODE_128,
            global.Html5QrcodeSupportedFormats.EAN_13
          ],
          verbose: false
        });
        active = true;
        await html5Scanner.start(
          { facingMode: 'environment' },
          { fps: 12, qrbox: { width: 240, height: 180 }, aspectRatio: 1.333 },
          (decodedText) => {
            if (active) handleDecoded(decodedText, onDetect);
          },
          () => {}
        );
        return;
      } catch (err) {
        await stop();
        // Native BarcodeDetector 폴백 시도
        if (!('BarcodeDetector' in global)) {
          if (onError) onError('카메라 시작 실패: ' + (err.message || err));
          return;
        }
      }
    }

    // 2) Native BarcodeDetector 폴백
    if ('BarcodeDetector' in global) {
      try {
        const detector = new global.BarcodeDetector({
          formats: ['data_matrix', 'qr_code', 'code_128', 'ean_13']
        });
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
          audio: false
        });
        container.innerHTML = '';
        const video = document.createElement('video');
        video.setAttribute('playsinline', 'true');
        video.muted = true;
        video.className = 'w-full h-full object-cover rounded-2xl';
        video.srcObject = stream;
        container.appendChild(video);
        await video.play();
        active = true;

        const loop = async () => {
          if (!active) return;
          try {
            const barcodes = await detector.detect(video);
            if (barcodes && barcodes.length > 0 && barcodes[0].rawValue) {
              handleDecoded(barcodes[0].rawValue, onDetect);
            }
          } catch (_) {}
          rafId = requestAnimationFrame(loop);
        };
        rafId = requestAnimationFrame(loop);
        return;
      } catch (err) {
        await stop();
        if (onError) onError('카메라 권한을 허용해 주세요: ' + (err.message || err));
        return;
      }
    }

    if (onError) onError('바코드 스캔 라이브러리를 불러오지 못했어요. 인터넷 연결을 확인하거나 아래 텍스트 입력창을 사용해 주세요.');
  }

  global.BarcodeScanner = {
    start,
    stop,
    isActive: () => active
  };
})(window);
