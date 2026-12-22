/**
 * 태안과 재고·유통기한 관리 v2.0 — 프론트엔드 UI 컨트롤러 (js/app.js)
 */
(function () {
  'use strict';

  const DB = window.InventoryDB;
  const Store = DB.Store;
  const Parser = window.GS1Parser;
  const Scanner = window.BarcodeScanner;
  const Vision = window.AIVision;

  // ===== 상태 =====
  let serverLots = [];
  let serverOrders = [];
  let serverMeta = { clinicName: '태안과', pinEnabled: false, pinHash: '' };
  let syncMode = 'local';
  let alertThreshold = 30;
  let searchQuery = '';
  let viewMode = 'summary'; // 'summary' | 'lots' | 'orders'
  let filterOrderOnly = false;
  let expandedProducts = new Set();
  let isBusy = false;

  // 입고 모달 임시 상태
  let currentIntakeTab = 'photo';
  let scanQueue = [];       // GS1 바코드 스캔 대기 항목
  let selectedPhotoFiles = [];
  let aiPreviewItems = [];
  let textPreviewItems = [];
  let lotPickerCurrentProduct = '';
  let pendingDeductProduct = '';
  let aiThumbPool = [];
  let manualPhotoThumb = '';

  // PIN 입력 상태
  let pinBuffer = '';

  // ===== 유틸 =====
  function getTodayMidnight() {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate());
  }

  function computeDDay(isoDateStr) {
    if (!isoDateStr) return 9999;
    const p = String(isoDateStr).split('-').map(Number);
    if (p.length !== 3 || p.some(isNaN)) return 9999;
    return Math.round((new Date(p[0], p[1] - 1, p[2]).getTime() - getTodayMidnight().getTime()) / 86400000);
  }

  function formatDDayLabel(dDay) {
    if (dDay >= 9000) return '기한 없음';
    if (dDay < 0) return `D+${Math.abs(dDay)} 만료`;
    if (dDay === 0) return '오늘 만료';
    return `D-${dDay}`;
  }

  function getDDayPillStyle(dDay) {
    if (dDay >= 9000) return 'background:#F2F4F6;color:#6B7684;';
    if (dDay < 0) return 'background:#FFECEE;color:#F04452;';
    if (dDay <= alertThreshold) return 'background:#FFF3DC;color:#C97A00;';
    if (dDay <= 90) return 'background:#E8F3FF;color:#3182F6;';
    return 'background:#E8F8EE;color:#00A854;';
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function showToast(message, options = {}) {
    const container = document.getElementById('toastContainer');
    container.innerHTML = '';

    const el = document.createElement('div');
    el.className = 'toast-enter pointer-events-auto px-5 py-3 rounded-full shadow-2xl text-[13px] font-medium flex items-center gap-3.5 max-w-full';
    el.style.background = options.isError ? '#D92D3A' : '#191F28';
    el.style.color = '#FFFFFF';

    const msg = document.createElement('span');
    msg.className = 'truncate';
    msg.textContent = message;
    el.appendChild(msg);

    if (options.undoToken) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'shrink-0 text-[13px] font-bold cursor-pointer hover:opacity-80';
      btn.style.color = '#64A8FF';
      btn.textContent = '되돌리기';
      btn.addEventListener('click', () => {
        el.remove();
        runUndo(options.undoToken);
      });
      el.appendChild(btn);
    }

    container.appendChild(el);
    setTimeout(() => {
      if (!el.isConnected) return;
      el.style.opacity = '0';
      el.style.transition = 'opacity 0.25s ease';
      setTimeout(() => el.remove(), 260);
    }, options.undoToken ? 5500 : 2800);
  }

  function refreshIcons() {
    if (window.lucide && typeof window.lucide.createIcons === 'function') {
      window.lucide.createIcons();
    }
  }

  // ===== PIN 잠금 =====
  function checkPinGate() {
    const overlay = document.getElementById('pinOverlay');
    const lockBtn = document.getElementById('btnLockNow');

    if (serverMeta.pinEnabled && serverMeta.pinHash) {
      lockBtn.classList.remove('hidden');
      if (!DB.isPinSessionUnlocked()) {
        pinBuffer = '';
        updatePinDots(false);
        document.getElementById('pinErrorMsg').classList.add('hidden');
        overlay.classList.remove('hidden');
        refreshIcons();
      } else {
        overlay.classList.add('hidden');
      }
    } else {
      lockBtn.classList.add('hidden');
      overlay.classList.add('hidden');
    }
  }

  function updatePinDots(isErr) {
    const dots = document.querySelectorAll('#pinDotsWrap .pin-dot');
    dots.forEach((dot, idx) => {
      dot.classList.toggle('hidden', idx >= Math.max(4, pinBuffer.length));
      dot.classList.toggle('filled', idx < pinBuffer.length);
      dot.classList.toggle('error', !!isErr);
    });
  }

  async function submitPin() {
    if (pinBuffer.length < 4) {
      showPinError('4~6자리 숫자를 입력해 주세요');
      return;
    }
    const ok = await Store.verifyPin(pinBuffer);
    if (ok) {
      const remember = document.getElementById('pinRememberCheck').checked;
      DB.setPinUnlockedLocally(remember ? 7 : 0);
      document.getElementById('pinOverlay').classList.add('hidden');
      pinBuffer = '';
      showToast('잠금이 해제되었어요');
    } else {
      showPinError('PIN 번호가 일치하지 않아요');
      pinBuffer = '';
    }
  }

  function showPinError(msg) {
    const errEl = document.getElementById('pinErrorMsg');
    errEl.textContent = msg;
    errEl.classList.remove('hidden');
    updatePinDots(true);
    const wrap = document.getElementById('pinDotsWrap');
    wrap.classList.remove('pin-shake');
    void wrap.offsetWidth;
    wrap.classList.add('pin-shake');
    setTimeout(() => updatePinDots(false), 380);
  }

  function handlePinKey(key) {
    const errEl = document.getElementById('pinErrorMsg');
    errEl.classList.add('hidden');
    if (key === 'clear') {
      pinBuffer = '';
      updatePinDots(false);
      return;
    }
    if (key === 'back') {
      pinBuffer = pinBuffer.slice(0, -1);
      updatePinDots(false);
      return;
    }
    if (/^\d$/.test(key) && pinBuffer.length < 6) {
      pinBuffer += key;
      updatePinDots(false);
      // 4~6자리 입력 후 4자리 일치 시 자동 해제 시도 (6자리 PIN이면 4자리 불일치해도 에러 안 띄움)
      if (pinBuffer.length >= 4) {
        Store.verifyPin(pinBuffer).then(matched => {
          if (matched) {
            const remember = document.getElementById('pinRememberCheck').checked;
            DB.setPinUnlockedLocally(remember ? 7 : 0);
            document.getElementById('pinOverlay').classList.add('hidden');
            pinBuffer = '';
          } else if (pinBuffer.length === 6) {
            showPinError('PIN 번호가 일치하지 않아요');
            pinBuffer = '';
          }
        });
      }
    }
  }

  // ===== 데이터 반영 =====
  function applySnapshot(snap) {
    serverLots = Array.isArray(snap.lots) ? snap.lots : [];
    serverOrders = Array.isArray(snap.orders) ? snap.orders : [];
    serverMeta = snap.meta || { clinicName: '태안과', pinEnabled: false, pinHash: '' };
    syncMode = snap.mode || 'local';

    const dot = document.getElementById('syncModeDot');
    const badge = document.getElementById('syncModeBadge');
    const statusLabel = document.getElementById('headerStatusLabel');
    const banner = document.getElementById('localModeBanner');
    const footerDot = document.getElementById('footerDot');
    const footerLabel = document.getElementById('footerLabel');

    if (syncMode === 'firestore') {
      dot.style.background = '#00A854';
      badge.style.background = '#E8F8EE';
      badge.style.color = '#008744';
      statusLabel.textContent = `실시간 동기화 · ${snap.updatedAt.slice(11)}`;
      banner.classList.add('hidden');
      footerDot.style.background = '#00A854';
      footerLabel.textContent = `태안과 재고·유통기한 관리 v2.4 · Firestore 실시간 동기화 (${snap.clinicId})`;
    } else {
      dot.style.background = '#C97A00';
      badge.style.background = '#FFF3DC';
      badge.style.color = '#C97A00';
      statusLabel.textContent = '로컬 모드';
      banner.classList.remove('hidden');
      footerDot.style.background = '#C97A00';
      footerLabel.textContent = '태안과 재고·유통기한 관리 v2.4 · 로컬 모드 (설정에서 Firebase 연결 가능)';
    }

    document.getElementById('loadingState').classList.add('hidden');
    document.getElementById('dashboardContent').classList.remove('hidden');

    checkPinGate();
    renderAll();
  }

  // ===== 그룹핑 및 렌더링 =====
  function getProductGroups() {
    const map = new Map();
    serverLots.forEach((lot) => {
      const dDay = computeDDay(lot.expiryDate);
      const enriched = { ...lot, dDay };
      if (!map.has(lot.name)) {
        map.set(lot.name, { name: lot.name, category: lot.category || '기타', unit: lot.unit || '개', safety: 0, thumbnail: '', lots: [] });
      }
      const g = map.get(lot.name);
      g.lots.push(enriched);
      if ((lot.safetyStock || 0) > g.safety) g.safety = lot.safetyStock;
      if (!g.thumbnail && lot.thumbnail) g.thumbnail = lot.thumbnail;
    });

    const groups = Array.from(map.values()).map((g) => {
      g.lots.sort((a, b) => a.dDay - b.dDay);
      const totalQty = g.lots.reduce((sum, l) => sum + (l.qty || 0), 0);
      const activeLots = g.lots.filter((l) => l.qty > 0);
      const soonestLot = activeLots.length > 0 ? activeLots[0] : g.lots[0];
      let orderStatus = 'unset';
      if (totalQty === 0) orderStatus = 'need';
      else if (g.safety > 0) orderStatus = totalQty <= g.safety ? 'need' : 'ok';

      return {
        ...g,
        totalQty,
        orderStatus,
        soonestExpiry: soonestLot ? soonestLot.expiryDate : '',
        soonestDDay: soonestLot ? soonestLot.dDay : 9999
      };
    });

    groups.sort((a, b) => a.soonestDDay - b.soonestDDay);
    return groups;
  }

  function matchesSearch(lot, q) {
    if (!q) return true;
    const serials = (lot.serials || []).map((s) => s.serial).join(' ');
    return `${lot.name} ${lot.lot} ${lot.standardCode} ${lot.manufacturer} ${lot.ingredient} ${lot.location} ${serials}`.toLowerCase().includes(q);
  }

  function renderOrderBadge(g) {
    if (g.orderStatus === 'need') {
      return `<button type="button" data-action="set-safety" data-product="${escapeHtml(g.name)}" class="toss-btn px-2 py-0.5 rounded-full text-[11px] font-semibold cursor-pointer" style="background:#FFECEE;color:#F04452;">발주 필요</button>`;
    }
    if (g.orderStatus === 'ok') {
      return `<button type="button" data-action="set-safety" data-product="${escapeHtml(g.name)}" class="toss-btn px-2 py-0.5 rounded-full text-[11px] font-semibold cursor-pointer" style="background:#E8F3FF;color:#3182F6;">충분</button>`;
    }
    return `<button type="button" data-action="set-safety" data-product="${escapeHtml(g.name)}" class="toss-btn px-2 py-0.5 rounded-full text-[11px] font-medium cursor-pointer" style="background:#F2F4F6;color:#6B7684;">기준 미설정</button>`;
  }

  function renderAll() {
    const allGroups = getProductGroups();
    const totalUnits = allGroups.reduce((s, g) => s + g.totalQty, 0);
    const orderNeedCount = allGroups.filter((g) => g.orderStatus === 'need').length;
    const soonest = allGroups.find((g) => g.totalQty > 0 && g.soonestDDay < 9000) || allGroups.find((g) => g.soonestDDay < 9000);

    document.getElementById('statProducts').textContent = `${allGroups.length}종`;
    document.getElementById('statUnits').textContent = `${totalUnits.toLocaleString('ko-KR')}개`;

    const orderEl = document.getElementById('statOrderCount');
    const pendingOrders = serverOrders.filter((o) => o.status === '발주 중');
    const orderBadgeCount = pendingOrders.length > 0 ? pendingOrders.length : orderNeedCount;
    orderEl.textContent = `${orderBadgeCount}건`;
    orderEl.style.color = pendingOrders.length > 0 ? '#3182F6' : orderNeedCount > 0 ? '#F04452' : '#191F28';

    const dl = document.getElementById('productNameDatalist');
    if (dl) dl.innerHTML = allGroups.map((g) => `<option value="${escapeHtml(g.name)}">`).join('');

    if (soonest) {
      document.getElementById('statSoonestName').textContent = soonest.name;
      const dEl = document.getElementById('statSoonestDate');
      dEl.textContent = formatDDayLabel(soonest.soonestDDay);
      dEl.style.color = soonest.soonestDDay < 0 ? '#F04452' : soonest.soonestDDay <= alertThreshold ? '#C97A00' : '#3182F6';
    } else {
      document.getElementById('statSoonestName').textContent = '-';
      document.getElementById('statSoonestDate').textContent = '-';
    }

    document.getElementById('btnClearSearch').classList.toggle('hidden', !searchQuery);
    document.getElementById('activeFilterBar').classList.toggle('hidden', !filterOrderOnly);
    document.getElementById('statOrderBtn').style.boxShadow =
      viewMode === 'orders' ? '0 0 0 2px #3182F6' : filterOrderOnly ? '0 0 0 2px #F04452' : '0 1px 6px rgba(25,31,40,0.03)';

    const vs = document.getElementById('viewSummaryBtn');
    const vl = document.getElementById('viewLotsBtn');
    const vo = document.getElementById('viewOrdersBtn');
    [vs, vl, vo].forEach((b) => { if (b) { b.style.background = 'transparent'; b.style.color = '#8B95A1'; } });
    if (viewMode === 'summary') { vs.style.background = '#E8F3FF'; vs.style.color = '#3182F6'; }
    else if (viewMode === 'lots') { vl.style.background = '#E8F3FF'; vl.style.color = '#3182F6'; }
    else if (viewMode === 'orders') { vo.style.background = '#E8F3FF'; vo.style.color = '#3182F6'; }

    document.querySelectorAll('.threshold-btn').forEach((btn) => {
      const val = Number(btn.dataset.threshold);
      btn.style.background = val === alertThreshold ? '#3182F6' : 'transparent';
      btn.style.color = val === alertThreshold ? '#FFFFFF' : '#6B7684';
    });

    const q = searchQuery.trim().toLowerCase();
    const filtered = allGroups.filter((g) => {
      if (filterOrderOnly && g.orderStatus !== 'need') return false;
      if (!q) return true;
      return g.lots.some((l) => matchesSearch(l, q));
    });

    const summaryEl = document.getElementById('productSummaryView');
    const lotsEl = document.getElementById('lotDetailView');
    const ordersEl = document.getElementById('ordersView');
    const emptyEl = document.getElementById('emptyState');

    if (viewMode === 'orders') {
      summaryEl.classList.add('hidden');
      lotsEl.classList.add('hidden');
      emptyEl.classList.add('hidden');
      ordersEl.classList.remove('hidden');
      renderOrdersView(allGroups);
    } else {
      ordersEl.classList.add('hidden');
      if (!filtered.length) {
        summaryEl.classList.add('hidden');
        lotsEl.classList.add('hidden');
        emptyEl.classList.remove('hidden');
      } else {
        emptyEl.classList.add('hidden');
        if (viewMode === 'summary') {
          summaryEl.classList.remove('hidden');
          lotsEl.classList.add('hidden');
          renderSummaryCards(filtered);
        } else {
          summaryEl.classList.add('hidden');
          lotsEl.classList.remove('hidden');
          renderLotDetailList(filtered, q);
        }
      }
    }
    refreshIcons();
  }

  function renderSummaryCards(groups) {
    document.getElementById('productSummaryView').innerHTML = groups.map((g) => {
      const isOpen = expandedProducts.has(g.name);
      const lotBadge = g.lots.length > 1
        ? `<span class="px-2 py-0.5 rounded-full text-[11px] font-semibold tabular-nums" style="background:#E8F3FF;color:#3182F6;">${g.lots.length}로트</span>`
        : '';

      const drawer = isOpen ? `
        <div class="px-4 sm:px-5 pb-4 pt-1 space-y-2">
          <div class="h-px w-full mb-2" style="background:#F2F4F6;"></div>
          ${g.lots.map((l) => {
            const sub = [
              l.manufacturer && !l.manufacturer.includes('미확인') ? l.manufacturer : '',
              l.standardCode ? `${l.standardCode}` : '',
              l.location
            ].filter(Boolean).join(' · ');

            const serialRows = (l.serials || []).map((s) => `
              <div class="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl bg-white text-[12px]">
                <div class="min-w-0">
                  <span class="font-mono font-semibold truncate block" style="color:${s.status === '보유' ? '#191F28' : '#8B95A1'};">${escapeHtml(s.serial)}</span>
                  ${s.note ? `<span class="text-[10px] truncate block" style="color:#8B95A1;">${escapeHtml(s.note)}</span>` : ''}
                </div>
                <select data-serial-id="${escapeHtml(s.id)}" class="serial-status-select px-2 py-1 rounded-lg text-[11px] font-semibold bg-[#F2F4F6] cursor-pointer focus:outline-none shrink-0">
                  <option value="보유" ${s.status === '보유' ? 'selected' : ''}>보유</option>
                  <option value="사용완료" ${s.status === '사용완료' ? 'selected' : ''}>사용완료</option>
                  <option value="폐기" ${s.status === '폐기' ? 'selected' : ''}>폐기</option>
                </select>
              </div>
            `).join('');

            return `
              <div class="rounded-2xl p-3 space-y-2" style="background:#F9FAFB;">
                <div class="flex items-center justify-between gap-2">
                  <div class="min-w-0">
                    <div class="flex items-center gap-1.5 flex-wrap">
                      <span class="text-[12px] font-bold tabular-nums" style="color:#191F28;">Lot ${escapeHtml(l.lot || '-')}</span>
                      <span class="text-[11px] tabular-nums" style="color:#4E5968;">${escapeHtml(l.expiryDate)}</span>
                      <span class="px-1.5 py-0.5 rounded-full text-[10px] font-semibold tabular-nums" style="${getDDayPillStyle(l.dDay)}">${formatDDayLabel(l.dDay)}</span>
                    </div>
                    ${sub ? `<p class="text-[11px] mt-0.5 truncate tabular-nums" style="color:#8B95A1;">${escapeHtml(sub)}</p>` : ''}
                  </div>
                  <span class="text-[14px] font-bold tabular-nums shrink-0" style="color:#191F28;">${l.qty}${escapeHtml(l.unit || '개')}</span>
                </div>
                ${serialRows ? `<div class="space-y-1 max-h-48 overflow-y-auto pr-0.5">${serialRows}</div>` : '<p class="text-[11px]" style="color:#8B95A1;">등록된 일련번호 없음</p>'}
              </div>
            `;
          }).join('')}
        </div>
      ` : '';

      return `
        <article class="toss-card overflow-hidden">
          <div class="toss-card-pad flex flex-col gap-3.5">
            <div class="flex items-start gap-3 min-w-0">
              <button
                type="button"
                data-action="open-photo"
                data-product="${escapeHtml(g.name)}"
                class="toss-btn shrink-0 w-[52px] h-[52px] rounded-2xl overflow-hidden flex items-center justify-center cursor-pointer border border-black/[0.05]"
                style="background:#F2F4F6;color:#8B95A1;"
                title="${g.thumbnail ? '대표 사진 크게 보기·변경' : '대표 사진 등록'}"
              >
                ${g.thumbnail
                  ? `<img src="${escapeHtml(g.thumbnail)}" alt="${escapeHtml(g.name)}" class="w-full h-full object-cover" loading="lazy" />`
                  : `<i data-lucide="camera" class="w-5 h-5 opacity-60"></i>`
                }
              </button>
              <div class="space-y-1.5 min-w-0 flex-1">
                <div class="flex items-center gap-1.5 flex-wrap">
                  <span class="px-2 py-0.5 rounded-full text-[11px] font-medium" style="background:#F2F4F6;color:#4E5968;">${escapeHtml(g.category)}</span>
                  ${lotBadge}
                  ${renderOrderBadge(g)}
                </div>
                <h2 class="text-[17px] font-bold tracking-tight truncate" style="color:#191F28;" title="${escapeHtml(g.name)}">${escapeHtml(g.name)}</h2>
                <div class="flex items-center gap-2 flex-wrap">
                  ${g.soonestExpiry
                    ? `<span class="text-[12px]" style="color:#8B95A1;">최임박</span>
                       <span class="text-[13px] font-semibold tabular-nums" style="color:#4E5968;">${escapeHtml(g.soonestExpiry)}</span>
                       <span class="px-2 py-0.5 rounded-full text-[11px] font-bold tabular-nums" style="${getDDayPillStyle(g.soonestDDay)}">${formatDDayLabel(g.soonestDDay)}</span>`
                    : `<span class="text-[12px]" style="color:#8B95A1;">유통기한</span>
                       <span class="px-2 py-0.5 rounded-full text-[11px] font-semibold" style="background:#F2F4F6;color:#6B7684;">기한 없음</span>`
                  }
                </div>
              </div>
            </div>

            <div class="flex items-center justify-between gap-2 pt-3 border-t border-[#F2F4F6]">
              <button type="button" data-action="toggle-expand" data-product="${escapeHtml(g.name)}" class="toss-btn inline-flex items-center gap-1 text-[12px] font-semibold cursor-pointer" style="color:#8B95A1;">
                <span>${isOpen ? '접기' : '로트·일련번호'}</span>
                <i data-lucide="${isOpen ? 'chevron-up' : 'chevron-down'}" class="w-3.5 h-3.5"></i>
              </button>

              <div class="flex items-center gap-2.5 shrink-0">
                <button type="button" data-action="prod-dec" data-product="${escapeHtml(g.name)}" ${isBusy ? 'disabled' : ''} class="toss-btn w-10 h-10 rounded-2xl text-[19px] font-bold flex items-center justify-center cursor-pointer" style="background:#F2F4F6;color:#333D4B;" aria-label="1개 사용">−</button>
                <div class="min-w-[54px] text-center">
                  <span class="toss-qty font-bold tabular-nums" style="color:${g.orderStatus === 'need' ? '#F04452' : '#191F28'};">${g.totalQty}</span>
                  <span class="text-[12px] ml-0.5" style="color:#4E5968;">${escapeHtml(g.unit)}</span>
                </div>
                <button type="button" data-action="prod-inc" data-product="${escapeHtml(g.name)}" ${isBusy ? 'disabled' : ''} class="toss-btn w-10 h-10 rounded-2xl text-[19px] font-bold flex items-center justify-center cursor-pointer" style="background:#E8F3FF;color:#3182F6;" aria-label="1개 입고">+</button>
              </div>
            </div>
          </div>
          ${drawer}
        </article>
      `;
    }).join('');
  }

  function renderLotDetailList(groups, q) {
    const lots = groups.flatMap((g) => g.lots).filter((l) => matchesSearch(l, q)).sort((a, b) => a.dDay - b.dDay);
    document.getElementById('lotDetailList').innerHTML = lots.map((l) => `
      <div class="px-5 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
        <div class="min-w-0">
          <div class="flex items-center gap-2 flex-wrap">
            <span class="text-[15px] font-bold" style="color:#191F28;">${escapeHtml(l.name)}</span>
            <span class="px-2 py-0.5 rounded-full text-[11px] font-bold tabular-nums" style="${getDDayPillStyle(l.dDay)}">${formatDDayLabel(l.dDay)}</span>
          </div>
          <p class="text-[12px] tabular-nums mt-0.5" style="color:#8B95A1;">${escapeHtml(l.expiryDate)} · Lot ${escapeHtml(l.lot || '-')}${l.standardCode ? ' · ' + escapeHtml(l.standardCode) : ''}${l.location ? ' · ' + escapeHtml(l.location) : ''}</p>
        </div>
        <div class="flex items-center gap-2 shrink-0">
          <button type="button" data-action="lot-inc" data-lot-id="${escapeHtml(l.id)}" class="toss-btn px-3 py-1.5 rounded-xl text-[12px] font-semibold cursor-pointer" style="background:#E8F3FF;color:#3182F6;">+1 입고</button>
          <span class="min-w-[44px] text-right text-[15px] font-bold tabular-nums" style="color:#191F28;">${l.qty}${escapeHtml(l.unit || '개')}</span>
        </div>
      </div>
    `).join('');
  }

  function renderOrdersView(allGroups) {
    const pending = serverOrders.filter((o) => o.status === '발주 중');
    const completedOrCanceled = serverOrders.filter((o) => o.status !== '발주 중').slice(0, 20);
    const needOrderGroups = allGroups.filter((g) => g.orderStatus === 'need');

    document.getElementById('pendingOrdersCountBadge').textContent = `${pending.length}건`;
    document.getElementById('orderNeededCountBadge').textContent = `${needOrderGroups.length}건`;

    const pList = document.getElementById('pendingOrdersList');
    if (!pending.length) {
      pList.innerHTML = '<div class="p-6 text-center text-[13px]" style="color:#8B95A1;">현재 입고 대기 중인 발주가 없어요.</div>';
    } else {
      pList.innerHTML = pending.map((o) => `
        <div class="px-5 py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div class="min-w-0">
            <div class="flex items-center gap-2 flex-wrap">
              <span class="text-[15px] font-bold" style="color:#191F28;">${escapeHtml(o.productName)}</span>
              <span class="px-2 py-0.5 rounded-full text-[11px] font-bold" style="background:#FFF3DC;color:#C97A00;">발주 중</span>
              <span class="text-[13px] font-bold tabular-nums" style="color:#3182F6;">${o.qty}${escapeHtml(o.unit || '개')}</span>
            </div>
            <p class="text-[12px] tabular-nums mt-0.5" style="color:#8B95A1;">발주일: ${escapeHtml(o.orderDate || '-')}${o.supplier ? ' · ' + escapeHtml(o.supplier) : ''}${o.note ? ' · ' + escapeHtml(o.note) : ''}</p>
          </div>
          <div class="flex items-center gap-1.5 shrink-0">
            <button type="button" data-action="order-receive" data-order-id="${escapeHtml(o.id)}" class="toss-btn toss-primary px-3 py-1.5 rounded-xl text-[12px] font-semibold cursor-pointer">입고 완료</button>
            <button type="button" data-action="order-cancel" data-order-id="${escapeHtml(o.id)}" class="toss-btn toss-pill-btn px-2.5 py-1.5 rounded-xl text-[12px] font-semibold cursor-pointer" style="color:#F04452;">취소</button>
          </div>
        </div>
      `).join('');
    }

    const nList = document.getElementById('orderNeededList');
    if (!needOrderGroups.length) {
      nList.innerHTML = '<div class="p-6 text-center text-[13px]" style="color:#8B95A1;">현재 발주가 필요한 품목이 없어요 (재고 충분)</div>';
    } else {
      nList.innerHTML = needOrderGroups.map((g) => `
        <div class="px-5 py-3 flex items-center justify-between gap-3">
          <div class="min-w-0">
            <div class="text-[14px] font-bold truncate" style="color:#191F28;">${escapeHtml(g.name)}</div>
            <div class="text-[12px] tabular-nums" style="color:#8B95A1;">현재 <span style="color:#F04452;font-weight:700;">${g.totalQty}${escapeHtml(g.unit)}</span> / 기준 ${g.safety}${escapeHtml(g.unit)}</div>
          </div>
          <button type="button" data-action="quick-order" data-product="${escapeHtml(g.name)}" data-unit="${escapeHtml(g.unit)}" data-suggest="${Math.max(1, (g.safety || 1) - g.totalQty)}" class="toss-btn px-3 py-1.5 rounded-xl text-[12px] font-semibold cursor-pointer shrink-0" style="background:#E8F3FF;color:#3182F6;">발주 등록</button>
        </div>
      `).join('');
    }

    const rList = document.getElementById('recentOrdersList');
    if (!completedOrCanceled.length) {
      rList.innerHTML = '<div class="p-6 text-center text-[13px]" style="color:#8B95A1;">최근 완료/취소된 발주 이력이 없어요.</div>';
    } else {
      rList.innerHTML = completedOrCanceled.map((o) => `
        <div class="px-5 py-3 flex items-center justify-between gap-3 text-[13px]">
          <div class="min-w-0">
            <div class="flex items-center gap-2 flex-wrap">
              <span class="font-bold" style="color:#191F28;">${escapeHtml(o.productName)}</span>
              <span class="px-2 py-0.5 rounded-full text-[11px] font-semibold" style="${o.status === '입고 완료' ? 'background:#E8F8EE;color:#00A854;' : 'background:#F2F4F6;color:#8B95A1;'}">${escapeHtml(o.status)}</span>
            </div>
            <p class="text-[11px] tabular-nums mt-0.5" style="color:#8B95A1;">발주일: ${escapeHtml(o.orderDate || '-')}${o.receivedDate ? ' · 입고일: ' + escapeHtml(o.receivedDate) : ''}${o.lot ? ' · Lot ' + escapeHtml(o.lot) : ''}</p>
          </div>
          <span class="font-bold tabular-nums shrink-0" style="color:#4E5968;">${o.qty}${escapeHtml(o.unit || '개')}</span>
        </div>
      `).join('');
    }
  }

  // ===== 핵심 재고 액션 =====
  function setBusy(val) {
    isBusy = !!val;
    document.querySelectorAll('button[data-action="prod-dec"], button[data-action="prod-inc"]').forEach((btn) => {
      btn.disabled = isBusy;
    });
  }

  function openDeductConfirm(productName) {
    if (isBusy) return;
    const targetLots = serverLots
      .filter((l) => l.name === productName && l.qty > 0)
      .sort((a, b) => String(a.expiryDate || '9999-99-99').localeCompare(String(b.expiryDate || '9999-99-99')));

    if (!targetLots.length) {
      showToast('사용 처리할 보유 재고가 없어요.', { isError: true });
      return;
    }

    const fefoLot = targetLots[0];
    const totalQty = targetLots.reduce((sum, l) => sum + (l.qty || 0), 0);
    const unit = fefoLot.unit || '개';
    const heldSerial = (fefoLot.serials || []).find((s) => s.status === '보유');
    const snText = heldSerial && heldSerial.serial && heldSerial.serial !== '미입력'
      ? ` · SN ${heldSerial.serial}`
      : '';

    pendingDeductProduct = productName;
    document.getElementById('deductConfirmProductName').textContent = productName;
    document.getElementById('deductConfirmLotInfo').textContent =
      `차감 로트(FEFO): Lot ${fefoLot.lot || '-'} · ${fefoLot.expiryDate || '기한 미입력'}${snText}`;
    document.getElementById('deductConfirmQtyInfo').textContent =
      `현재 재고 ${totalQty}${unit} → ${Math.max(0, totalQty - 1)}${unit}`;

    document.getElementById('deductConfirmModal').classList.remove('hidden');
    refreshIcons();
  }

  async function runDeduct(productName) {
    if (isBusy) return;
    setBusy(true);
    try {
      const res = await Store.deductFefoUnit(productName);
      showToast(`${productName} 1개 사용 처리 (Lot ${res.undoToken.lot})`, { undoToken: res.undoToken });
    } catch (err) {
      showToast(err.message || '차감 실패', { isError: true });
    } finally {
      setBusy(false);
    }
  }

  async function runAddToLot(lotObj) {
    if (isBusy) return;
    setBusy(true);
    try {
      const res = await Store.addUnitToLot(lotObj, '미입력');
      showToast(`${lotObj.name} 1개 입고 (Lot ${res.undoToken.lot})`, { undoToken: res.undoToken });
    } catch (err) {
      showToast(err.message || '입고 실패', { isError: true });
    } finally {
      setBusy(false);
    }
  }

  async function runUndo(token) {
    if (isBusy) return;
    setBusy(true);
    try {
      await Store.undoAction(token);
      showToast('방금 변경을 원래대로 되돌렸어요');
    } catch (err) {
      showToast('되돌리기 실패: ' + (err.message || err), { isError: true });
    } finally {
      setBusy(false);
    }
  }

  function handleProductPlus(productName) {
    if (isBusy) return;
    const lots = serverLots
      .filter((l) => l.name === productName)
      .sort((a, b) => computeDDay(a.expiryDate) - computeDDay(b.expiryDate));
    if (lots.length === 1) {
      runAddToLot(lots[0]);
      return;
    }
    lotPickerCurrentProduct = productName;
    document.getElementById('lotPickerProductName').textContent = productName;
    document.getElementById('lotPickerList').innerHTML = lots.map((l) => `
      <button type="button" data-pick-lot-id="${escapeHtml(l.id)}" class="toss-btn w-full px-4 py-3.5 rounded-2xl bg-[#F9FAFB] hover:bg-[#E8F3FF] flex items-center justify-between text-left cursor-pointer">
        <div>
          <div class="text-[14px] font-bold tabular-nums" style="color:#191F28;">Lot ${escapeHtml(l.lot || '-')}</div>
          <div class="text-[12px] tabular-nums" style="color:#8B95A1;">${escapeHtml(l.expiryDate)} · ${formatDDayLabel(computeDDay(l.expiryDate))}</div>
        </div>
        <span class="text-[14px] font-bold tabular-nums" style="color:#3182F6;">${l.qty} → ${l.qty + 1}</span>
      </button>
    `).join('');
    document.getElementById('lotPickerModal').classList.remove('hidden');
  }

  // ===== 통합 입고 모달 (바코드 스캔 / 사진 AI / 텍스트 / 직접입력) =====
  function switchIntakeTab(tab) {
    if (tab !== 'scan' && Scanner.isActive()) {
      stopCameraScanner();
    }
    currentIntakeTab = tab;
    document.querySelectorAll('.intake-tab-btn').forEach(btn => {
      const active = btn.dataset.intakeTab === tab;
      btn.style.background = active ? '#FFFFFF' : 'transparent';
      btn.style.color = active ? '#3182F6' : '#6B7684';
      btn.style.boxShadow = active ? '0 1px 4px rgba(25,31,40,0.08)' : 'none';
    });

    ['scan', 'photo', 'text', 'manual'].forEach(t => {
      const panel = t === 'manual' ? document.getElementById('addLotForm') : document.getElementById(`intakePanel-${t}`);
      panel.classList.toggle('hidden', t !== tab);
    });

    if (tab === 'photo') {
      const hasKey = !!DB.getGeminiKey();
      document.getElementById('aiKeyMissingBox').classList.toggle('hidden', hasKey);
    }
    refreshIcons();
  }

  function openIntakeModal(initialTab, prefillProductName) {
    document.getElementById('intakeModal').classList.remove('hidden');
    switchIntakeTab(initialTab || 'photo');
    setAiError('');
    if (prefillProductName) {
      document.getElementById('fName').value = prefillProductName;
      autofillManualFormByProductName(prefillProductName);
    }
  }

  async function stopCameraScanner() {
    await Scanner.stop();
    document.getElementById('btnStartScan').classList.remove('hidden');
    document.getElementById('btnStopScan').classList.add('hidden');
    document.getElementById('scannerViewport').innerHTML = `
      <div class="text-center px-6 py-8">
        <i data-lucide="scan-barcode" class="w-9 h-9 mx-auto mb-2 text-white/60"></i>
        <p class="text-[13px] font-semibold text-white">GS1 2D 바코드(DataMatrix) 연속 스캔</p>
        <p class="text-[11px] mt-1 text-white/60">표준코드(01) · 유통기한(17) · 로트(10) · 일련번호(21) 자동 분리</p>
      </div>
    `;
    refreshIcons();
  }

  function handleBarcodeDetected(rawText) {
    const parsed = Parser.parseGS1(rawText);
    if (!parsed.isGs1) {
      showToast('GS1 형식이 아닌 바코드예요. 텍스트 탭에서 확인해 주세요.', { isError: true });
      return;
    }

    // 중복 일련번호 방지
    if (parsed.serial) {
      const dupInQueue = scanQueue.some(q => (q.serials || []).includes(parsed.serial));
      if (dupInQueue) {
        showToast(`이미 스캔된 일련번호예요 (${parsed.serial})`, { isError: true });
        return;
      }
      const dupInDb = serverLots.some(l => (l.serials || []).some(s => s.serial === parsed.serial && s.status === '보유'));
      if (dupInDb) {
        showToast(`이미 보유 중인 일련번호예요 (${parsed.serial})`, { isError: true });
        return;
      }
    }

    const item = Parser.matchCatalog({
      standardCode: parsed.standardCode,
      lot: parsed.lot,
      expiryDate: parsed.expiryDate,
      qty: 1,
      serials: parsed.serial ? [parsed.serial] : [],
      note: parsed.mfgDate ? `MFG ${parsed.mfgDate}` : '바코드 스캔'
    }, serverLots);

    scanQueue = Parser.groupIntakeItems([...scanQueue, item]);
    renderEditablePreviewList('scanQueueList', scanQueue, 'scan');
    showToast(`스캔 완료: ${item.name} (${parsed.serial || '일련번호 없음'})`);
  }

  /**
   * 스캔 / 사진 AI / 텍스트 변환 결과 공용 편집 카드 렌더러
   */
  function renderEditablePreviewList(containerId, items, modeKey) {
    const el = document.getElementById(containerId);
    const totalUnits = items.reduce((s, it) => { const q = parseInt(it.qty, 10); return s + (isNaN(q) ? 1 : Math.max(0, q)); }, 0);

    if (modeKey === 'scan') {
      document.getElementById('scanQueueCount').textContent = String(totalUnits);
      document.getElementById('btnCommitScanQueue').disabled = items.length === 0;
    } else if (modeKey === 'ai') {
      document.getElementById('aiPreviewCount').textContent = `${items.length}로트 · 총 ${totalUnits}개`;
      document.getElementById('aiPreviewWrap').classList.toggle('hidden', items.length === 0);
    } else if (modeKey === 'text') {
      document.getElementById('textPreviewCount').textContent = `${items.length}로트 · 총 ${totalUnits}개`;
      document.getElementById('textPreviewWrap').classList.toggle('hidden', items.length === 0);
    }

    if (!items.length) {
      el.innerHTML = '<div class="rounded-2xl p-4 text-center text-[12px]" style="background:#F9FAFB;color:#8B95A1;">대기 중인 항목이 없어요.</div>';
      return;
    }

    el.innerHTML = items.map((it, idx) => {
      const cleanName = String(it.name || '').trim();
      const existsInDb = !!serverLots.some(l => l.name === cleanName);
      const isNew = !existsInDb;
      const showMatchedNote = !isNew && !!(it.originalDetectedName && it.originalDetectedName.trim() && it.originalDetectedName.trim() !== cleanName);
      const parsedQty = parseInt(it.qty, 10);
      const displayQty = isNaN(parsedQty) ? 1 : Math.max(0, parsedQty);
      const catVal = it.category || (isNew ? '소모품' : '주사제');
      const hasThumbPool = modeKey === 'ai' && aiThumbPool.length > 1;

      return `
      <div class="rounded-2xl p-3.5 space-y-2.5 border border-[#E5E8EB]" style="background:#F9FAFB;" data-preview-mode="${modeKey}" data-preview-idx="${idx}">
        <div class="flex items-center justify-between gap-2">
          <div class="flex items-center gap-1.5 flex-wrap">
            ${isNew
              ? `<span class="px-2 py-0.5 rounded-full text-[11px] font-bold" style="background:#E8F8EE;color:#00A854;">신규 품목</span>`
              : `<span class="px-2 py-0.5 rounded-full text-[11px] font-bold" style="background:#E8F3FF;color:#3182F6;">기존 품목</span>`
            }
            ${displayQty === 0
              ? `<span class="px-2 py-0.5 rounded-full text-[11px] font-semibold" style="background:#FFF3DC;color:#C97A00;">수량 0 · 사전등록</span>`
              : ''
            }
          </div>
          <button type="button" data-remove-preview="${modeKey}:${idx}" class="p-1.5 rounded-lg hover:bg-[#FFECEE] cursor-pointer" style="color:#F04452;" title="삭제">
            <i data-lucide="trash-2" class="w-4 h-4"></i>
          </button>
        </div>

        <div class="flex items-center gap-2.5">
          ${it.thumbnail ? `
            <div class="relative shrink-0 w-12 h-12 rounded-xl overflow-hidden border border-[#E5E8EB] bg-white">
              <img src="${escapeHtml(it.thumbnail)}" alt="대표 사진" class="w-full h-full object-cover" />
              <button type="button" data-clear-thumb="${modeKey}:${idx}" class="absolute top-0.5 right-0.5 w-4 h-4 rounded-full bg-black/65 text-white text-[10px] flex items-center justify-center cursor-pointer" title="대표 사진 제외">×</button>
            </div>
          ` : ''}
          <div class="flex-1 min-w-0 space-y-1">
            <input type="text" data-field="name" list="productNameDatalist" value="${escapeHtml(it.name)}" placeholder="품목명 *" class="w-full bg-white px-3 py-1.5 rounded-xl text-[13px] font-bold border border-[#E5E8EB] focus:outline-none focus:border-[#3182F6]" />
            ${(modeKey === 'ai' && (it.thumbnail || aiThumbPool.length > 0)) ? `
              <div class="flex items-center gap-2 text-[11px]" style="color:#8B95A1;">
                <span>${it.thumbnail ? '대표 썸네일 저장됨' : '대표 썸네일 없음'}</span>
                ${(hasThumbPool || (!it.thumbnail && aiThumbPool.length > 0)) ? `
                  <button type="button" data-cycle-thumb="${modeKey}:${idx}" class="font-bold cursor-pointer" style="color:#3182F6;">${it.thumbnail ? '다른 사진 선택' : '사진 연결'}</button>
                ` : ''}
              </div>
            ` : ''}
          </div>
        </div>

        ${showMatchedNote ? `
          <div class="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-xl text-[11px]" style="background:#E8F3FF;color:#1B64DA;">
            <span class="truncate"><strong>기존 품목 자동 매칭</strong> · 인식명: ${escapeHtml(it.originalDetectedName)}</span>
            <button type="button" data-use-original="${modeKey}:${idx}" class="shrink-0 font-bold underline cursor-pointer">신규로 등록</button>
          </div>
        ` : ''}

        <div class="grid grid-cols-3 gap-1.5">
          <div>
            <label class="block text-[10px] font-semibold mb-0.5" style="color:#8B95A1;">로트(Lot)</label>
            <input type="text" data-field="lot" value="${escapeHtml(it.lot || '')}" placeholder="선택" class="w-full bg-white px-2.5 py-1.5 rounded-xl text-[12px] border border-[#E5E8EB] tabular-nums" />
          </div>
          <div>
            <label class="block text-[10px] font-semibold mb-0.5" style="color:#8B95A1;">사용기한 (선택)</label>
            <input type="date" data-field="expiryDate" value="${escapeHtml(it.expiryDate || '')}" class="w-full bg-white px-2.5 py-1.5 rounded-xl text-[12px] border border-[#E5E8EB] tabular-nums" />
          </div>
          <div>
            <label class="block text-[10px] font-semibold mb-0.5" style="color:#8B95A1;">수량 (0=사전)</label>
            <input type="number" min="0" data-field="qty" value="${displayQty}" class="w-full bg-white px-2.5 py-1.5 rounded-xl text-[12px] font-bold border border-[#E5E8EB] tabular-nums" />
          </div>
        </div>

        <div class="grid grid-cols-3 gap-1.5">
          <div>
            <label class="block text-[10px] font-semibold mb-0.5" style="color:#8B95A1;">분류</label>
            <select data-field="category" class="w-full bg-white px-2 py-1.5 rounded-xl text-[11px] font-semibold border border-[#E5E8EB]">
              <option value="주사제" ${catVal === '주사제' ? 'selected' : ''}>주사제</option>
              <option value="의약품" ${catVal === '의약품' ? 'selected' : ''}>의약품</option>
              <option value="소모품" ${catVal === '소모품' ? 'selected' : ''}>소모품</option>
              <option value="검사시약" ${catVal === '검사시약' ? 'selected' : ''}>검사시약</option>
              <option value="기타" ${catVal === '기타' ? 'selected' : ''}>기타</option>
            </select>
          </div>
          <div>
            <label class="block text-[10px] font-semibold mb-0.5" style="color:#8B95A1;">단위</label>
            <input type="text" data-field="unit" value="${escapeHtml(it.unit || '개')}" placeholder="개/박스" class="w-full bg-white px-2.5 py-1.5 rounded-xl text-[11px] border border-[#E5E8EB]" />
          </div>
          <div>
            <label class="block text-[10px] font-semibold mb-0.5" style="color:#8B95A1;">안전재고</label>
            <input type="number" min="0" data-field="safetyStock" value="${Math.max(0, parseInt(it.safetyStock, 10) || 0)}" class="w-full bg-white px-2.5 py-1.5 rounded-xl text-[11px] border border-[#E5E8EB] tabular-nums" />
          </div>
        </div>

        <div class="grid grid-cols-3 gap-1.5">
          <input type="text" data-field="manufacturer" value="${escapeHtml(it.manufacturer || '')}" placeholder="제조사" class="w-full bg-white px-2.5 py-1.5 rounded-xl text-[11px] border border-[#E5E8EB]" />
          <input type="text" data-field="standardCode" value="${escapeHtml(it.standardCode || '')}" placeholder="표준코드" class="w-full bg-white px-2.5 py-1.5 rounded-xl text-[11px] border border-[#E5E8EB] tabular-nums" />
          <input type="text" data-field="location" value="${escapeHtml(it.location || '냉장고')}" placeholder="보관위치" class="w-full bg-white px-2.5 py-1.5 rounded-xl text-[11px] border border-[#E5E8EB]" />
        </div>

        ${(it.serials && it.serials.length) ? `
          <div class="text-[11px] px-2.5 py-1.5 rounded-xl bg-white border border-[#E5E8EB]" style="color:#4E5968;">
            <span class="font-bold" style="color:#3182F6;">일련번호 ${it.serials.length}건:</span>
            <span class="font-mono break-all">${escapeHtml(it.serials.join(', '))}</span>
          </div>
        ` : ''}
      </div>
    `;
    }).join('');
    refreshIcons();
  }

  function getPreviewArray(modeKey) {
    if (modeKey === 'scan') return scanQueue;
    if (modeKey === 'ai') return aiPreviewItems;
    return textPreviewItems;
  }

  function setPreviewArray(modeKey, arr) {
    if (modeKey === 'scan') {
      scanQueue = arr;
      renderEditablePreviewList('scanQueueList', scanQueue, 'scan');
    } else if (modeKey === 'ai') {
      aiPreviewItems = arr;
      renderEditablePreviewList('aiPreviewList', aiPreviewItems, 'ai');
    } else {
      textPreviewItems = arr;
      renderEditablePreviewList('textPreviewList', textPreviewItems, 'text');
    }
  }

  async function commitIntakeItems(modeKey, sourceTag) {
    const items = getPreviewArray(modeKey);
    if (!items.length) return;
    for (const it of items) {
      if (!it.name || !it.name.trim()) {
        showToast('품목명이 비어 있는 항목이 있어요.', { isError: true });
        return;
      }
    }
    try {
      const res = await Store.addLotsBatch(items, sourceTag);
      setPreviewArray(modeKey, []);
      if (modeKey === 'text') document.getElementById('bulkTextInput').value = '';
      if (modeKey === 'photo' || modeKey === 'ai') {
        selectedPhotoFiles = [];
        aiThumbPool = [];
        renderPhotoThumbs();
      }
      closeModal('intakeModal');
      if (res.totalAddedUnits === 0) {
        showToast(`품목 ${res.totalNewLots || items.length}건이 사전 등록되었어요!`);
      } else {
        showToast(`총 ${res.totalAddedUnits}개 입고가 등록되었어요!`);
      }
    } catch (err) {
      showToast('등록 실패: ' + (err.message || err), { isError: true });
    }
  }

  function setAiError(msg) {
    const box = document.getElementById('aiErrorBox');
    if (!box) return;
    if (!msg) {
      box.textContent = '';
      box.classList.add('hidden');
    } else {
      box.textContent = msg;
      box.classList.remove('hidden');
    }
  }

  function renderPhotoThumbs() {
    const wrap = document.getElementById('photoThumbs');
    const btn = document.getElementById('btnRunAiVision');
    if (!selectedPhotoFiles.length) {
      wrap.classList.add('hidden');
      wrap.innerHTML = '';
      btn.disabled = true;
      return;
    }
    wrap.classList.remove('hidden');
    btn.disabled = false;
    wrap.innerHTML = selectedPhotoFiles.map((file, idx) => {
      const url = URL.createObjectURL(file);
      return `
        <div class="relative shrink-0 w-20 h-20 rounded-xl overflow-hidden border border-[#E5E8EB]">
          <img src="${url}" alt="선택 사진" class="w-full h-full object-cover" />
          <button type="button" data-remove-photo="${idx}" class="absolute top-1 right-1 w-5 h-5 rounded-full bg-black/65 text-white flex items-center justify-center text-[11px] cursor-pointer">×</button>
        </div>
      `;
    }).join('');
  }

  function autofillManualFormByProductName(name) {
    const found = serverLots.find(l => l.name === name);
    if (!found) return;
    if (found.category) document.getElementById('fCategory').value = found.category;
    if (found.standardCode) document.getElementById('fCode').value = found.standardCode;
    if (found.manufacturer) document.getElementById('fMfg').value = found.manufacturer;
    if (found.ingredient) document.getElementById('fIngredient').value = found.ingredient;
    if (found.location) document.getElementById('fLocation').value = found.location;
    if (found.unit) document.getElementById('fUnit').value = found.unit;
    if (found.safetyStock !== undefined) document.getElementById('fSafety').value = found.safetyStock || 0;
  }

  function updateManualPhotoPreview() {
    const wrap = document.getElementById('fPhotoPreviewWrap');
    const img = document.getElementById('fPhotoPreviewImg');
    if (manualPhotoThumb) {
      img.src = manualPhotoThumb;
      wrap.classList.remove('hidden');
    } else {
      img.src = '';
      wrap.classList.add('hidden');
    }
  }

  function openProductPhotoModal(productName) {
    const g = getProductGroups().find(x => x.name === productName);
    if (!g) return;
    document.getElementById('productPhotoTargetName').value = g.name;
    document.getElementById('productPhotoModalTitle').textContent = g.name;
    const img = document.getElementById('productPhotoPreviewImg');
    const empty = document.getElementById('productPhotoEmptyState');
    const delBtn = document.getElementById('btnDeleteProductPhoto');
    if (g.thumbnail) {
      img.src = g.thumbnail;
      img.classList.remove('hidden');
      empty.classList.add('hidden');
      delBtn.classList.remove('hidden');
    } else {
      img.src = '';
      img.classList.add('hidden');
      empty.classList.remove('hidden');
      delBtn.classList.add('hidden');
    }
    document.getElementById('productPhotoModal').classList.remove('hidden');
    refreshIcons();
  }

  // ===== 설정 모달 =====
  function openSettingsModal() {
    const cfg = DB.getStoredFirebaseConfig();
    document.getElementById('settingsFirebaseInput').value = cfg ? JSON.stringify(cfg, null, 2) : '';
    const fbStatus = document.getElementById('settingsFbStatus');
    if (syncMode === 'firestore') {
      fbStatus.textContent = 'Firestore 연결됨';
      fbStatus.style.background = '#E8F8EE';
      fbStatus.style.color = '#00A854';
    } else {
      fbStatus.textContent = '로컬 모드';
      fbStatus.style.background = '#FFF3DC';
      fbStatus.style.color = '#C97A00';
    }

    document.getElementById('settingsGeminiKey').value = DB.getGeminiKey();
    document.getElementById('settingsGeminiModel').value = DB.getGeminiModel();
    document.getElementById('settingsPinEnabled').checked = !!serverMeta.pinEnabled;
    document.getElementById('settingsPinInput').value = '';
    document.getElementById('settingsModal').classList.remove('hidden');
    refreshIcons();
  }

  function closeModal(id) {
    if (id === 'intakeModal' && Scanner.isActive()) {
      stopCameraScanner();
    }
    document.getElementById(id).classList.add('hidden');
  }

  // ===== 이벤트 바인딩 =====
  function bindEvents() {
    // 헤더
    document.getElementById('btnHome').addEventListener('click', () => {
      searchQuery = '';
      document.getElementById('searchInput').value = '';
      alertThreshold = 30;
      filterOrderOnly = false;
      viewMode = 'summary';
      renderAll();
    });
    document.getElementById('btnOpenIntake').addEventListener('click', () => openIntakeModal('photo'));
    document.getElementById('btnOpenSettings').addEventListener('click', openSettingsModal);
    document.getElementById('btnBannerSetupFirebase').addEventListener('click', openSettingsModal);
    document.getElementById('btnLockNow').addEventListener('click', () => {
      DB.clearPinUnlock();
      checkPinGate();
    });

    // 1개 사용(차감) 실수 방지 확인 모달 버튼
    document.getElementById('btnConfirmDeduct').addEventListener('click', () => {
      const target = pendingDeductProduct;
      pendingDeductProduct = '';
      closeModal('deductConfirmModal');
      if (target) runDeduct(target);
    });

    // 검색 / 뷰 / 임박기준
    document.getElementById('searchInput').addEventListener('input', (e) => { searchQuery = e.target.value; renderAll(); });
    document.getElementById('btnClearSearch').addEventListener('click', () => {
      searchQuery = '';
      document.getElementById('searchInput').value = '';
      renderAll();
    });
    document.getElementById('viewSummaryBtn').addEventListener('click', () => { viewMode = 'summary'; renderAll(); });
    document.getElementById('viewLotsBtn').addEventListener('click', () => { viewMode = 'lots'; renderAll(); });
    document.getElementById('viewOrdersBtn').addEventListener('click', () => { viewMode = 'orders'; renderAll(); });
    document.getElementById('statOrderBtn').addEventListener('click', () => { viewMode = 'orders'; renderAll(); });
    document.getElementById('btnBackToSummary').addEventListener('click', () => { viewMode = 'summary'; renderAll(); });
    document.getElementById('btnResetFilters').addEventListener('click', () => {
      filterOrderOnly = false;
      searchQuery = '';
      document.getElementById('searchInput').value = '';
      renderAll();
    });
    document.querySelectorAll('.threshold-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        alertThreshold = Number(btn.dataset.threshold);
        renderAll();
      });
    });

    // Empty state actions
    document.getElementById('btnEmptyAdd').addEventListener('click', () => openIntakeModal('photo'));
    document.getElementById('btnEmptySeedImport').addEventListener('click', async () => {
      try {
        const res = await Store.importSeedData();
        showToast(res.alreadyImported ? '초기 데이터가 이미 들어 있어요' : `초기 데이터 ${res.addedSerials}건이 등록되었어요`);
      } catch (err) {
        showToast('가져오기 실패: ' + (err.message || err), { isError: true });
      }
    });

    // 발주 생성 버튼
    document.getElementById('btnOpenOrderCreate').addEventListener('click', () => {
      document.getElementById('orderCreateForm').reset();
      document.getElementById('orderCreateQty').value = '1';
      document.getElementById('orderCreateUnit').value = '개';
      document.getElementById('orderCreateModal').classList.remove('hidden');
    });

    // 카드/목록/발주 위임 클릭
    const onAction = async (e) => {
      const btn = e.target.closest('button[data-action]');
      if (!btn) return;
      const { action, product, lotId, orderId } = btn.dataset;

      if (action === 'prod-dec') openDeductConfirm(product);
      else if (action === 'open-photo') openProductPhotoModal(product);
      else if (action === 'prod-inc') handleProductPlus(product);
      else if (action === 'lot-inc') {
        const f = serverLots.find((l) => l.id === lotId);
        if (f) runAddToLot(f);
      } else if (action === 'toggle-expand') {
        if (expandedProducts.has(product)) expandedProducts.delete(product);
        else expandedProducts.add(product);
        renderAll();
      } else if (action === 'set-safety') {
        const g = getProductGroups().find((x) => x.name === product);
        if (!g) return;
        document.getElementById('safetyProductName').value = product;
        document.getElementById('safetyModalDesc').textContent = `"${product}" 총 수량이 이 수량 이하일 때 발주 필요로 표시돼요.`;
        document.getElementById('safetyInput').value = g.safety;
        document.getElementById('safetyUnitLabel').textContent = g.unit;
        document.getElementById('safetyModal').classList.remove('hidden');
      } else if (action === 'quick-order') {
        document.getElementById('orderCreateForm').reset();
        document.getElementById('orderCreateName').value = product;
        document.getElementById('orderCreateQty').value = btn.dataset.suggest || '1';
        document.getElementById('orderCreateUnit').value = btn.dataset.unit || '개';
        document.getElementById('orderCreateModal').classList.remove('hidden');
      } else if (action === 'order-cancel') {
        try {
          await Store.cancelOrder(orderId);
          showToast('발주를 취소했어요');
        } catch (err) {
          showToast('취소 실패: ' + (err.message || err), { isError: true });
        }
      } else if (action === 'order-receive') {
        const ord = serverOrders.find((o) => o.id === orderId);
        if (!ord) return;
        document.getElementById('orderReceiveForm').reset();
        document.getElementById('orderReceiveId').value = ord.id;
        document.getElementById('orderReceiveName').value = ord.productName;
        document.getElementById('orderReceiveQty').value = ord.qty;
        document.getElementById('orderReceiveUnit').value = ord.unit || '개';
        document.getElementById('orderReceiveLot').value = ord.lot || '';
        document.getElementById('orderReceiveExpiry').value = ord.expiryDate || '';
        document.getElementById('orderReceiveModal').classList.remove('hidden');
      }
    };

    document.getElementById('productSummaryView').addEventListener('click', onAction);
    document.getElementById('lotDetailList').addEventListener('click', onAction);
    document.getElementById('ordersView').addEventListener('click', onAction);

    // 일련번호 개별 상태 변경
    document.getElementById('productSummaryView').addEventListener('change', async (e) => {
      const sel = e.target.closest('.serial-status-select');
      if (!sel) return;
      const serialId = sel.dataset.serialId;
      const newStatus = sel.value;
      try {
        await Store.updateSerialStatus(serialId, newStatus);
        showToast(`상태를 "${newStatus}"(으)로 변경했어요`);
      } catch (err) {
        showToast('상태 변경 실패: ' + (err.message || err), { isError: true });
      }
    });

    // 로트 선택 모달
    document.getElementById('lotPickerList').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-pick-lot-id]');
      if (!btn) return;
      const f = serverLots.find((l) => l.id === btn.dataset.pickLotId);
      closeModal('lotPickerModal');
      if (f) runAddToLot(f);
    });
    document.getElementById('btnLotPickerNewLot').addEventListener('click', () => {
      closeModal('lotPickerModal');
      openIntakeModal('manual', lotPickerCurrentProduct);
    });

    // 안전재고 폼
    document.getElementById('safetyForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = document.getElementById('safetyProductName').value;
      const val = Math.max(0, parseInt(document.getElementById('safetyInput').value, 10) || 0);
      closeModal('safetyModal');
      try {
        await Store.updateSafetyStock(name, val);
        showToast(val > 0 ? `${name} 발주 기준: ${val}개` : `${name} 발주 기준 해제`);
      } catch (err) {
        showToast('기준 저장 실패: ' + (err.message || err), { isError: true });
      }
    });

    // 발주 등록 / 입고 완료 폼
    document.getElementById('orderCreateForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = document.getElementById('orderCreateSubmitBtn');
      btn.disabled = true;
      try {
        const name = document.getElementById('orderCreateName').value.trim();
        await Store.createOrder({
          productName: name,
          qty: parseInt(document.getElementById('orderCreateQty').value, 10) || 1,
          unit: document.getElementById('orderCreateUnit').value.trim() || '개',
          supplier: document.getElementById('orderCreateSupplier').value.trim(),
          note: document.getElementById('orderCreateNote').value.trim()
        });
        closeModal('orderCreateModal');
        showToast(`"${name}" 발주를 등록했어요`);
      } catch (err) {
        showToast('발주 등록 실패: ' + (err.message || err), { isError: true });
      } finally {
        btn.disabled = false;
      }
    });

    document.getElementById('orderReceiveForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = document.getElementById('orderReceiveSubmitBtn');
      btn.disabled = true;
      try {
        const orderId = document.getElementById('orderReceiveId').value;
        const serialRaw = document.getElementById('orderReceiveSerials').value.trim();
        const serials = serialRaw ? serialRaw.split(/[\n,]+/).map(s => s.trim()).filter(Boolean) : [];
        const res = await Store.receiveOrder(orderId, {
          qty: parseInt(document.getElementById('orderReceiveQty').value, 10) || 1,
          lot: document.getElementById('orderReceiveLot').value.trim(),
          expiryDate: document.getElementById('orderReceiveExpiry').value,
          serials,
          note: document.getElementById('orderReceiveNote').value.trim()
        });
        closeModal('orderReceiveModal');
        showToast(`${res.productName} ${res.qty}개 입고 완료 · 재고에 자동 반영됨`);
      } catch (err) {
        showToast('입고 처리 실패: ' + (err.message || err), { isError: true });
      } finally {
        btn.disabled = false;
      }
    });

    // ===== 통합 입고 모달 이벤트 =====
    document.querySelectorAll('.intake-tab-btn').forEach(btn => {
      btn.addEventListener('click', () => switchIntakeTab(btn.dataset.intakeTab));
    });

    // Tab 1: 바코드 스캔
    document.getElementById('btnStartScan').addEventListener('click', async () => {
      document.getElementById('btnStartScan').classList.add('hidden');
      document.getElementById('btnStopScan').classList.remove('hidden');
      await Scanner.start(
        'scannerViewport',
        (decodedText) => handleBarcodeDetected(decodedText),
        (errMsg) => {
          showToast(errMsg, { isError: true });
          stopCameraScanner();
        }
      );
    });
    document.getElementById('btnStopScan').addEventListener('click', stopCameraScanner);
    document.getElementById('btnAddManualBarcode').addEventListener('click', () => {
      const inp = document.getElementById('manualBarcodeInput');
      const val = inp.value.trim();
      if (!val) return;
      handleBarcodeDetected(val);
      inp.value = '';
      inp.focus();
    });
    document.getElementById('manualBarcodeInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        document.getElementById('btnAddManualBarcode').click();
      }
    });
    document.getElementById('btnClearScanQueue').addEventListener('click', () => setPreviewArray('scan', []));
    document.getElementById('btnCommitScanQueue').addEventListener('click', () => commitIntakeItems('scan', '바코드스캔'));

    // Tab 2: 사진 AI 인식
    document.getElementById('btnGoSettingsForAi').addEventListener('click', () => {
      closeModal('intakeModal');
      openSettingsModal();
    });
    const onPhotoPicked = (e) => {
      const files = Array.from(e.target.files || []);
      if (!files.length) return;
      const maxPhotos = (Vision && Vision.MAX_PHOTOS) || 8;
      selectedPhotoFiles = [...selectedPhotoFiles, ...files].slice(0, maxPhotos);
      setAiError('');
      renderPhotoThumbs();
      e.target.value = '';
    };
    document.getElementById('photoCameraInput').addEventListener('change', onPhotoPicked);
    document.getElementById('photoGalleryInput').addEventListener('change', onPhotoPicked);
    document.getElementById('photoThumbs').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-remove-photo]');
      if (!btn) return;
      selectedPhotoFiles.splice(Number(btn.dataset.removePhoto), 1);
      setAiError('');
      renderPhotoThumbs();
    });
    document.getElementById('btnRunAiVision').addEventListener('click', async () => {
      if (!selectedPhotoFiles.length) return;
      const btn = document.getElementById('btnRunAiVision');
      const label = document.getElementById('btnRunAiVisionLabel');
      setAiError('');
      btn.disabled = true;
      label.textContent = 'AI가 사진·거래명세서를 판독하고 있어요...';
      try {
        const items = await Vision.analyzePhotos(selectedPhotoFiles, serverLots, (statusMsg) => {
          if (statusMsg) label.textContent = statusMsg;
        });
        if (!items.length) {
          setAiError('사진에서 제품 정보를 찾지 못했어요. 글자가 선명하게 보이도록 다시 촬영해 주세요.');
          showToast('사진에서 제품 정보를 찾지 못했어요.', { isError: true });
        } else {
          aiThumbPool = Array.isArray(items._thumbnails) ? items._thumbnails : [];
          setPreviewArray('ai', items);
          const meta = items._meta || {};
          const viaNote = meta.fallbackUsed ? ` (${meta.usedModel} 우회 완료)` : '';
          showToast(`${items.length}개 품목 정보를 추출했어요${viaNote}! 확인 후 등록해 주세요.`);
        }
      } catch (err) {
        if (err.message === 'NO_API_KEY') {
          document.getElementById('aiKeyMissingBox').classList.remove('hidden');
          setAiError('먼저 [설정]에서 Google AI Studio 무료 API 키를 저장해 주세요.');
          showToast('먼저 설정에서 Google AI Studio API 키를 입력해 주세요.', { isError: true });
        } else {
          const msg = err.message || 'AI 판독 실패';
          setAiError(msg);
          showToast(msg, { isError: true });
        }
      } finally {
        btn.disabled = selectedPhotoFiles.length === 0;
        label.textContent = '사진·명세서 AI 판독 시작';
      }
    });
    document.getElementById('btnCommitAiPreview').addEventListener('click', () => commitIntakeItems('ai', '사진AI인식'));

    // Tab 3: 텍스트 붙여넣기
    document.getElementById('btnInsertTextSample').addEventListener('click', () => {
      document.getElementById('bulkTextInput').value =
        '아이덴젤트 프리필드시린지 / 6RIQ03P21 / 2028-04-24 / 3개\n' +
        '(01)08806524000616(17)280131(10)VVV09A(21)99887766554433';
    });
    document.getElementById('btnParseBulkText').addEventListener('click', () => {
      const raw = document.getElementById('bulkTextInput').value;
      const parsed = Parser.parseBulkText(raw, serverLots);
      if (!parsed.length) {
        showToast('인식된 항목이 없어요. 형식을 확인해 주세요.', { isError: true });
        return;
      }
      setPreviewArray('text', parsed);
      showToast(`${parsed.length}개 항목으로 변환되었어요`);
    });
    document.getElementById('btnCommitTextPreview').addEventListener('click', () => commitIntakeItems('text', '텍스트일괄'));

    // 미리보기 카드 인라인 수정 & 썸네일 교체·삭제 위임
    const onPreviewChange = (e) => {
      const card = e.target.closest('[data-preview-mode]');
      if (!card) return;
      const modeKey = card.dataset.previewMode;
      const idx = Number(card.dataset.previewIdx);
      const field = e.target.dataset.field;
      if (!field) return;
      const arr = getPreviewArray(modeKey);
      if (!arr[idx]) return;
      if (field === 'qty' || field === 'safetyStock') {
        const parsed = parseInt(e.target.value, 10);
        arr[idx][field] = isNaN(parsed) ? 0 : Math.max(0, parsed);
      } else {
        arr[idx][field] = e.target.value;
      }
      if (field === 'qty') {
        const total = arr.reduce((s, it) => { const q = parseInt(it.qty, 10); return s + (isNaN(q) ? 1 : Math.max(0, q)); }, 0);
        if (modeKey === 'scan') document.getElementById('scanQueueCount').textContent = String(total);
        else if (modeKey === 'ai') document.getElementById('aiPreviewCount').textContent = `${arr.length}로트 · 총 ${total}개`;
        else if (modeKey === 'text') document.getElementById('textPreviewCount').textContent = `${arr.length}로트 · 총 ${total}개`;
      }
    };
    const onPreviewClick = (e) => {
      const origBtn = e.target.closest('button[data-use-original]');
      if (origBtn) {
        const [modeKey, idxStr] = origBtn.dataset.useOriginal.split(':');
        const arr = [...getPreviewArray(modeKey)];
        const idx = Number(idxStr);
        if (arr[idx] && arr[idx].originalDetectedName) {
          arr[idx] = { ...arr[idx], name: arr[idx].originalDetectedName, matchedBy: '', isNewProduct: true };
          setPreviewArray(modeKey, arr);
        }
        return;
      }
      const clearThumbBtn = e.target.closest('button[data-clear-thumb]');
      if (clearThumbBtn) {
        const [modeKey, idxStr] = clearThumbBtn.dataset.clearThumb.split(':');
        const arr = [...getPreviewArray(modeKey)];
        const idx = Number(idxStr);
        if (arr[idx]) {
          arr[idx] = { ...arr[idx], thumbnail: '', photoIndex: -1 };
          setPreviewArray(modeKey, arr);
        }
        return;
      }
      const cycleThumbBtn = e.target.closest('button[data-cycle-thumb]');
      if (cycleThumbBtn) {
        const [modeKey, idxStr] = cycleThumbBtn.dataset.cycleThumb.split(':');
        const arr = [...getPreviewArray(modeKey)];
        const idx = Number(idxStr);
        if (arr[idx] && aiThumbPool.length > 0) {
          const curIdx = aiThumbPool.indexOf(arr[idx].thumbnail);
          const nextIdx = (curIdx + 1) % aiThumbPool.length;
          arr[idx] = { ...arr[idx], thumbnail: aiThumbPool[nextIdx], photoIndex: nextIdx };
          setPreviewArray(modeKey, arr);
        }
        return;
      }
      const btn = e.target.closest('button[data-remove-preview]');
      if (!btn) return;
      const [modeKey, idxStr] = btn.dataset.removePreview.split(':');
      const arr = [...getPreviewArray(modeKey)];
      arr.splice(Number(idxStr), 1);
      setPreviewArray(modeKey, arr);
    };
    ['scanQueueList', 'aiPreviewList', 'textPreviewList'].forEach(id => {
      const node = document.getElementById(id);
      node.addEventListener('input', onPreviewChange);
      node.addEventListener('change', onPreviewChange);
      node.addEventListener('click', onPreviewClick);
    });

    // Tab 4: 직접 입력 폼 & 대표 사진 선택
    document.getElementById('fName').addEventListener('change', (e) => {
      autofillManualFormByProductName(e.target.value.trim());
    });
    document.getElementById('fPhoto').addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!file) return;
      try {
        manualPhotoThumb = await Vision.createThumbnailDataUrl(file, 280, 0.72);
        updateManualPhotoPreview();
      } catch (err) {
        showToast(err.message || '사진을 불러오지 못했어요', { isError: true });
      }
    });
    document.getElementById('btnClearManualPhoto').addEventListener('click', () => {
      manualPhotoThumb = '';
      updateManualPhotoPreview();
    });
    document.getElementById('addLotForm').addEventListener('submit', async (e) => {
      e.preventDefault();
      const serialRaw = document.getElementById('fSerials').value.trim();
      const serials = serialRaw ? serialRaw.split(/[\n,]+/).map(s => s.trim()).filter(Boolean) : [];
      const parsedQty = parseInt(document.getElementById('fQty').value, 10);
      const payload = {
        name: document.getElementById('fName').value.trim(),
        category: document.getElementById('fCategory').value,
        expiryDate: document.getElementById('fExpiry').value,
        qty: isNaN(parsedQty) ? 1 : Math.max(0, parsedQty),
        unit: document.getElementById('fUnit').value.trim() || '개',
        safetyStock: Math.max(0, parseInt(document.getElementById('fSafety').value, 10) || 0),
        lot: document.getElementById('fLot').value.trim(),
        standardCode: document.getElementById('fCode').value.trim(),
        manufacturer: document.getElementById('fMfg').value.trim(),
        ingredient: document.getElementById('fIngredient').value.trim(),
        location: document.getElementById('fLocation').value.trim(),
        thumbnail: manualPhotoThumb,
        note: document.getElementById('fNote').value.trim(),
        serials
      };
      const btn = document.getElementById('addLotSubmitBtn');
      btn.disabled = true;
      try {
        const res = await Store.addLotsBatch([payload], '직접입력');
        document.getElementById('addLotForm').reset();
        document.getElementById('fUnit').value = '개';
        document.getElementById('fLocation').value = '냉장고';
        document.getElementById('fSafety').value = '0';
        manualPhotoThumb = '';
        updateManualPhotoPreview();
        closeModal('intakeModal');
        showToast(res.totalAddedUnits === 0 ? `"${payload.name}" 품목을 사전 등록했어요` : `"${payload.name}" 로트를 등록했어요`);
      } catch (err) {
        showToast('등록 실패: ' + (err.message || err), { isError: true });
      } finally {
        btn.disabled = false;
      }
    });

    // 제품 대표 사진 모달 (변경 · 삭제)
    const onProductPhotoUpdate = async (e) => {
      const file = e.target.files && e.target.files[0];
      e.target.value = '';
      if (!file) return;
      const targetName = document.getElementById('productPhotoTargetName').value;
      if (!targetName) return;
      try {
        const thumbUrl = await Vision.createThumbnailDataUrl(file, 280, 0.72);
        await Store.updateProductThumbnail(targetName, thumbUrl);
        openProductPhotoModal(targetName);
        showToast('제품 대표 사진을 저장했어요');
      } catch (err) {
        showToast(err.message || '대표 사진 저장 실패', { isError: true });
      }
    };
    document.getElementById('productPhotoCameraInput').addEventListener('change', onProductPhotoUpdate);
    document.getElementById('productPhotoGalleryInput').addEventListener('change', onProductPhotoUpdate);
    document.getElementById('btnDeleteProductPhoto').addEventListener('click', async () => {
      const targetName = document.getElementById('productPhotoTargetName').value;
      if (!targetName) return;
      try {
        await Store.updateProductThumbnail(targetName, '');
        closeModal('productPhotoModal');
        showToast('대표 사진을 삭제했어요');
      } catch (err) {
        showToast('삭제 실패: ' + (err.message || err), { isError: true });
      }
    });

    // ===== 설정 모달 이벤트 =====
    document.getElementById('btnSaveFirebaseCfg').addEventListener('click', async () => {
      const raw = document.getElementById('settingsFirebaseInput').value;
      try {
        const parsed = DB.parseFirebaseConfigInput(raw);
        if (!DB.isValidFirebaseConfig(parsed)) {
          showToast('apiKey와 projectId가 포함된 올바른 firebaseConfig를 넣어 주세요.', { isError: true });
          return;
        }
        DB.saveFirebaseConfig(parsed);
        const res = await Store.init();
        if (res.mode === 'firestore' && res.ok) {
          closeModal('settingsModal');
          showToast('Firebase Firestore 실시간 동기화가 연결되었어요!');
        } else {
          showToast('Firestore 연결 오류: ' + (res.error || '규칙과 설정을 확인해 주세요'), { isError: true });
        }
      } catch (err) {
        showToast('설정 JSON 형식을 해석할 수 없어요: ' + (err.message || err), { isError: true });
      }
    });

    document.getElementById('btnDisconnectFirebase').addEventListener('click', async () => {
      DB.saveFirebaseConfig(null);
      await Store.init();
      closeModal('settingsModal');
      showToast('로컬 모드로 전환했어요');
    });

    document.getElementById('btnSaveGeminiKey').addEventListener('click', () => {
      DB.setGeminiKey(document.getElementById('settingsGeminiKey').value);
      DB.setGeminiModel(document.getElementById('settingsGeminiModel').value);
      showToast('AI 사진 인식 설정을 이 기기에 저장했어요');
    });

    document.getElementById('btnSavePin').addEventListener('click', async () => {
      const enabled = document.getElementById('settingsPinEnabled').checked;
      const pin = document.getElementById('settingsPinInput').value.trim();
      try {
        await Store.updatePinSetting(enabled, pin);
        document.getElementById('settingsPinInput').value = '';
        showToast(enabled ? '병원 공용 PIN 잠금이 적용되었어요' : 'PIN 잠금을 해제했어요');
      } catch (err) {
        showToast(err.message || 'PIN 설정 실패', { isError: true });
      }
    });

    document.getElementById('btnImportSeedData').addEventListener('click', async () => {
      try {
        const res = await Store.importSeedData();
        if (res.alreadyImported) {
          showToast('기존 시트 32건 데이터가 이미 등록되어 있어요');
        } else {
          showToast(`기존 시트 데이터 ${res.addedLots}로트 · ${res.addedSerials}건을 가져왔어요!`);
        }
      } catch (err) {
        showToast('가져오기 실패: ' + (err.message || err), { isError: true });
      }
    });

    document.getElementById('btnCsvSummary').addEventListener('click', () => Store.exportCsv('summary'));
    document.getElementById('btnCsvSerials').addEventListener('click', () => Store.exportCsv('serials'));
    document.getElementById('btnCsvOrders').addEventListener('click', () => Store.exportCsv('orders'));
    document.getElementById('btnJsonBackup').addEventListener('click', () => Store.exportJsonBackup());

    // PIN 키패드 및 물리 키보드
    document.getElementById('pinKeypad').addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-key]');
      if (!btn) return;
      handlePinKey(btn.dataset.key);
    });
    document.getElementById('btnPinSubmit').addEventListener('click', submitPin);
    document.addEventListener('keydown', (e) => {
      const overlay = document.getElementById('pinOverlay');
      if (overlay.classList.contains('hidden')) return;
      if (/^\d$/.test(e.key)) handlePinKey(e.key);
      else if (e.key === 'Backspace') handlePinKey('back');
      else if (e.key === 'Enter') submitPin();
    });

    // 모달 닫기
    document.querySelectorAll('[data-close-modal]').forEach((b) => {
      b.addEventListener('click', () => closeModal(b.dataset.closeModal));
    });
    ['intakeModal', 'settingsModal', 'deductConfirmModal', 'lotPickerModal', 'safetyModal', 'orderCreateModal', 'orderReceiveModal', 'productPhotoModal'].forEach((id) => {
      const el = document.getElementById(id);
      el.addEventListener('click', (e) => {
        if (e.target === el) closeModal(id);
      });
    });
  }

  // ===== 초기화 =====
  document.addEventListener('DOMContentLoaded', async () => {
    refreshIcons();
    bindEvents();
    Store.subscribe(applySnapshot);
    const res = await Store.init();
    if (!res.ok && res.error) {
      showToast('Firestore 연결 실패로 로컬 모드로 실행했어요', { isError: true });
    }
  });
})();
