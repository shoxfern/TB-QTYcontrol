/**
 * 現場物料與多階製程管理系統 - 模組 2/3：出貨評估、月曆、訂單詳情、零組件追溯與 Excel 導入 (wms-orders.js)
 * ----------------------------------------------------------------------
 * 效能優化重點：
 * 1. 所有批號進貨來源與報工追溯改用 Idx O(1) 雜湊表，不再掃描整份 transactions。
 * 2. 徹底修復 traceObserver / readinessObserver 無限迴圈（disconnect/observe + 版本簽章防重入）。
 * 3. 全部出貨搜尋加入防抖（120ms）與分頁「顯示更多」（預設 80 筆），表格流暢不卡頓。
 * 4. 完整保留：點擊展開零組件與進貨資料、儲存同步扣帳、已結案一鍵補扣/免扣、Excel 11 欄導入。
 */

(function () {
  const W = window._WmsInternal;
  if (!W) {
    console.error('[WMS] 請先在 index.html 載入 wms-core.js 再載入 wms-orders.js');
    return;
  }

  const {
    S, E, CState, Idx,
    ensureIndexes, ensureAuditIndex, debounce,
    parseNumOrExpr, resolveAllCalcInputs, matchMultiKeywords, scorePrimaryMatch,
    mountSearchCombo, scanAndEnhanceAllControls,
    formatLocalYmd, localTodayStr, diffDaysFromToday, formatCountdownBadge,
    sanitizeFirebaseKey, formatItemSpecHtml, findItemByCodeOrSpec,
    getOrderNo, selectHasValue, isWhExcelSyncedLot,
    getAvailableLotsForItem, getScheduleDeliveredToWhQty, getOutboundQtyForSched,
    getSmartLotOptions, genId, serverNow, openReasonModal,
    buildItemOptionsHtml, getBomSteps, getStepInputs, commitMultiPath, switchTabSafe, scrollActiveNavIntoView,
    stripAdminText, resolveLotDisplayInvoice, resolveStepName,
    decorateFilterableHeaders, applyNavReorgUi, hasRelJump, peekRelJump, pushRelJump, popRelJump, updateTraceBackBtn, execRelBack,
    getInboundLotsFifoForMaterial, computeGlobalOrderMaterialAllocations,
    computeOrderMaterialFifo, getOrderMaterialPack
  } = W;

  /* ==================== 1. 月曆分頁容器與燈號計算 ==================== */
  function ensureCalendarTabAndPanel() {
    applyNavReorgUi();
    const container = document.querySelector('main.container');
    if (container && !document.getElementById('ship-reminder-bar')) {
      const bar = document.createElement('div');
      bar.id = 'ship-reminder-bar';
      bar.className = 'ship-reminder-bar hidden';
      container.insertBefore(bar, container.firstChild);
    }
  }

  function getScheduleLightInfo(sc, allocMap = null) {
    if (!sc) return { light: 'CLOSED', label: '已結案', missingCount: 0, shortageText: '' };
    const qty = E.roundQty(Number(sc.qty) || 0);
    const shipped = E.roundQty(Number(sc.shippedQty) || 0);
    const rem = E.roundQty(Math.max(0, qty - shipped));
    const isIssue = Boolean(sc.issueFlag || sc.status === 'ISSUE');
    if (isIssue) return { light: 'ISSUE', label: '異常', missingCount: rem, shortageText: sc.issueReason || '異常' };
    if (sc.status === 'CLOSED' || sc.status === 'AUTO_CLOSED' || rem <= 0.0001) {
      return { light: 'CLOSED', label: '已出貨', missingCount: 0, shortageText: '' };
    }

    const pack = getOrderMaterialPack(sc, allocMap);
    const shortRows = (pack.rows || []).filter(r => r.role === 'SHORTAGE' || r.lotNo === '待補進貨批號' || r.lotNo === '缺料');

    if (shortRows.length > 0) {
      const shortText = shortRows.map(r => `${r.itemCode} 缺 ${r.qty}`).join('、');
      const rootShort = shortRows.find(r => r.itemCode === sc.itemCode);
      const miss = rootShort ? E.roundQty(Number(rootShort.qty) || 0) : 0;
      return {
        light: 'RED',
        label: miss > 0 ? `不足(${miss})` : '缺料',
        missingCount: miss > 0 ? miss : rem,
        shortageText: shortText
      };
    }

    const diff = diffDaysFromToday(sc.dueDate);
    if (pack.needProduce > 0.0001 && diff !== null && diff <= 3) {
      return { light: 'YELLOW', label: '趕工風險', missingCount: 0, shortageText: `待做 ${pack.needProduce} 顆，急件` };
    }
    return { light: 'GREEN', label: '足夠', missingCount: 0, shortageText: '' };
  }

  /* ==================== 2. 統一出貨評估分頁（安全防重入） ==================== */
  let isRenderingReadiness = false;

  function renderUnifiedReadinessPanel(preAllocMap = null) {
    const listEl = document.getElementById('readiness-list');
    if (!listEl || isRenderingReadiness) return;
    isRenderingReadiness = true;
    if (CState.readinessObserver) CState.readinessObserver.disconnect();
    try {
      applyNavReorgUi();
      const subView = CState.readinessSubView || 'CARDS';
      const allocMap = preAllocMap || computeGlobalOrderMaterialAllocations();
      const isAuth = Boolean(S.auth && S.auth.isAuthorized);
      const isAdmin = isAuth && S.auth.role === 'admin';

      const subSwitchHtml = `
        <div class="readiness-top-bar">
          <div class="readiness-sub-switch">
            <button type="button" class="readiness-sub-btn ${subView === 'CARDS' ? 'active' : ''}" data-rd-sub="CARDS">📦 總覽</button>
            <button type="button" class="readiness-sub-btn ${subView === 'CALENDAR' ? 'active' : ''}" data-rd-sub="CALENDAR">📅 日曆</button>
            <button type="button" class="readiness-sub-btn ${subView === 'SEARCH' ? 'active' : ''}" data-rd-sub="SEARCH">🔎 查詢</button>
          </div>
          <div class="readiness-top-actions">
            ${isAuth ? `<button type="button" class="btn btn-outline btn-sm" id="btn-rd-import">📥 Excel 導入</button>` : ''}
            ${isAdmin ? `<button type="button" class="btn btn-primary btn-sm" id="btn-rd-new-order">＋ 新增排程</button>` : ''}
          </div>
        </div>
        <div id="rd-sub-mount"></div>`;

      listEl.innerHTML = subSwitchHtml;
      listEl.querySelectorAll('[data-rd-sub]').forEach(btn => {
        btn.addEventListener('click', () => {
          const nextSub = btn.dataset.rdSub;
          if (nextSub === CState.readinessSubView) return;
          CState.readinessSubView = nextSub;
          renderUnifiedReadinessPanel();
        });
      });
      const impBtn = listEl.querySelector('#btn-rd-import');
      if (impBtn) impBtn.addEventListener('click', () => openExcelImportModal('SCHEDULE'));
      const newBtn = listEl.querySelector('#btn-rd-new-order');
      if (newBtn) newBtn.addEventListener('click', () => W.openCreateOrderModal && W.openCreateOrderModal());

      const subMount = listEl.querySelector('#rd-sub-mount');
      if (subView === 'CALENDAR') {
        renderCalendarGrid(subMount, allocMap);
        return;
      }
      if (subView === 'SEARCH') {
        renderAllShipmentsSearch(subMount, allocMap);
        return;
      }

      const openScheds = Object.values(S.schedules || {})
        .filter(sc => sc && getScheduleLightInfo(sc, allocMap).light !== 'CLOSED')
        .sort((a, b) => {
          const da = /^\d{4}-\d{2}-\d{2}$/.test(a.dueDate || '') ? a.dueDate : '9999-99-99';
          const db = /^\d{4}-\d{2}-\d{2}$/.test(b.dueDate || '') ? b.dueDate : '9999-99-99';
          return da.localeCompare(db) || (Number(a.priority || 50) - Number(b.priority || 50)) || String(a.schedId).localeCompare(String(b.schedId));
        });

      const cntGreen = openScheds.filter(s => ['GREEN', 'YELLOW'].includes(getScheduleLightInfo(s, allocMap).light)).length;
      const cntRed = openScheds.filter(s => ['RED', 'ISSUE'].includes(getScheduleLightInfo(s, allocMap).light)).length;
      const cntIssue = openScheds.filter(s => getScheduleLightInfo(s, allocMap).light === 'ISSUE').length;

      const lightBadgeMap = {
        GREEN: `<span class="badge badge-green">🟢 足夠</span>`,
        YELLOW: `<span class="badge badge-yellow">🟡 趕工</span>`,
        RED: `<span class="badge badge-red">🔴 缺料</span>`,
        ISSUE: `<span class="badge badge-red">⚠️ 異常</span>`
      };

      const activeFilter = (CState.readinessFilter === 'GREEN' || CState.readinessFilter === 'RED') ? CState.readinessFilter : 'ALL';
      const filteredScheds = openScheds.filter(sc => {
        const l = getScheduleLightInfo(sc, allocMap).light;
        if (activeFilter === 'GREEN') return l === 'GREEN' || l === 'YELLOW';
        if (activeFilter === 'RED') return l === 'RED' || l === 'ISSUE';
        return true;
      });

      const toolbarHtml = `
        <div class="readiness-toolbar">
          <div style="display:flex; gap:8px; flex-wrap:wrap; align-items:center; font-size:0.86rem;">
            <button type="button" class="rd-filter-pill is-all ${activeFilter === 'ALL' ? 'active' : ''}" data-rd-filter="ALL">全部 ${openScheds.length}</button>
            <button type="button" class="rd-filter-pill is-green ${activeFilter === 'GREEN' ? 'active' : ''}" data-rd-filter="GREEN">🟢 足夠 ${cntGreen}</button>
            <button type="button" class="rd-filter-pill is-red ${activeFilter === 'RED' ? 'active' : ''}" data-rd-filter="RED">🔴 ${cntIssue > 0 ? '缺料/異常' : '缺料'} ${cntRed}</button>
          </div>
        </div>`;

      if (filteredScheds.length === 0) {
        subMount.innerHTML = toolbarHtml + `<div class="empty-state">${openScheds.length === 0 ? '無待出訂單' : '無訂單'}</div>`;
      } else {
        const cardsHtml = filteredScheds.map(sc => {
          const info = getScheduleLightInfo(sc, allocMap);
          const pack = getOrderMaterialPack(sc, allocMap);
          const qty = E.roundQty(Number(sc.qty) || 0);
          const shipped = E.roundQty(Number(sc.shippedQty) || 0);
          const rem = E.roundQty(Math.max(0, qty - shipped));
          const needProd = E.roundQty(Number(pack.needProduce) || 0);
          const readyPct = rem > 0 ? Math.max(0, Math.min(100, Math.round(((rem - needProd) / rem) * 100))) : 100;
          const lineTag = sc.poLine ? `#${sc.poLine}` : '';
          const todoCls = (info.light === 'RED' || info.light === 'ISSUE') ? 'is-short' : (needProd <= 0.0001 ? 'is-done' : 'is-todo');

          return `
            <div class="readiness-card light-${info.light}" role="button" tabindex="0" data-rd-detail="${E.escapeHtml(sc.schedId)}" title="點擊查看訂單詳情">
              <div class="rd-card-top">
                <div class="rd-card-top-left">
                  ${lightBadgeMap[info.light] || ''}
                  <div class="rd-card-model">${E.escapeHtml(sc.itemCode)}</div>
                  <div class="rd-card-order">
                    <span>${E.escapeHtml(getOrderNo(sc) + lineTag)}</span>
                    ${sc.invoiceNo ? `<span class="badge badge-blue">${E.escapeHtml(sc.invoiceNo)}</span>` : ''}
                  </div>
                </div>
                <div class="rd-card-top-right">
                  ${(() => {
                    const m = String(sc.dueDate || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
                    const diff = diffDaysFromToday(sc.dueDate);
                    const tone = (info.light === 'ISSUE' || (diff !== null && diff <= 0))
                      ? 'tone-urgent'
                      : ((diff !== null && diff <= 7) ? 'tone-soon' : (m ? 'tone-normal' : 'tone-muted'));
                    if (m) {
                      return `<div class="rd-date-chip ${tone}"><span class="rd-date-yr">${m[1]}</span><span class="rd-date-md">${m[2]}<span class="rd-date-sep">/</span>${m[3]}</span></div>`;
                    }
                    return `<div class="rd-date-chip tone-muted"><span class="rd-date-md">${E.escapeHtml(sc.dueDate || '待排期')}</span></div>`;
                  })()}
                  ${formatCountdownBadge(sc.dueDate, false, info.light === 'ISSUE')}
                </div>
              </div>

              <div class="rd-metrics-row">
                <div class="rd-metric-box">
                  <span class="rd-metric-lbl">出貨數</span>
                  <span class="rd-metric-val">${rem}</span>
                </div>
                <div class="rd-metric-box ${todoCls}">
                  <span class="rd-metric-lbl">需做</span>
                  <span class="rd-metric-val">${needProd}</span>
                </div>
              </div>

              <div class="rd-mini-prog" title="現貨備妥率 ${readyPct}%">
                <div class="rd-mini-prog-fill light-${info.light}" style="width:${Math.max(readyPct, needProd > 0 ? 6 : 100)}%;"></div>
              </div>

              ${info.shortageText ? `<div class="rd-card-alert ${info.light === 'YELLOW' ? 'is-yellow' : 'is-red'}">${info.light === 'YELLOW' ? '⚠️' : '🚨'} ${E.escapeHtml(info.shortageText)}</div>` : ''}
            </div>`;
        }).join('');

        subMount.innerHTML = toolbarHtml + `<div class="readiness-grid">${cardsHtml}</div>`;
      }


      subMount.querySelectorAll('[data-rd-filter]').forEach(btn => {
        btn.addEventListener('click', () => {
          const next = btn.dataset.rdFilter;
          CState.readinessFilter = (CState.readinessFilter === next && next !== 'ALL') ? 'ALL' : next;
          renderUnifiedReadinessPanel(allocMap);
        });
      });
      subMount.querySelectorAll('[data-rd-detail]').forEach(card => {
        card.addEventListener('click', () => openOrderDetailModal(card.dataset.rdDetail));
        card.addEventListener('keydown', e => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            openOrderDetailModal(card.dataset.rdDetail);
          }
        });
      });
    } finally {
      isRenderingReadiness = false;
      if (CState.readinessObserver && listEl) CState.readinessObserver.observe(listEl, { childList: true });
    }
  }

  function startReadinessObserver() {
    const listEl = document.getElementById('readiness-list');
    if (!listEl || CState.readinessObserver) return;
    CState.readinessObserver = new MutationObserver(() => {
      if (!isRenderingReadiness && S.ui.activeTab === 'readiness' && !listEl.querySelector('.readiness-sub-switch')) {
        renderUnifiedReadinessPanel();
      }
    });
    CState.readinessObserver.observe(listEl, { childList: true });
  }

  function getGroupedOrderPacks(preAllocMap = null) {
    const allocMap = preAllocMap || computeGlobalOrderMaterialAllocations(false);
    const map = {};
    Object.values(S.schedules || {}).forEach(sc => {
      if (!sc) return;
      const orderNo = getOrderNo(sc) || sc.schedId;
      if (!map[orderNo]) {
        map[orderNo] = { orderNo, lines: [], orderDate: sc.orderDate || '', priority: Number(sc.priority) || 1 };
      }
      const info = getScheduleLightInfo(sc, allocMap);
      map[orderNo].lines.push({ sc, info });
      if (sc.orderDate && (!map[orderNo].orderDate || sc.orderDate < map[orderNo].orderDate)) {
        map[orderNo].orderDate = sc.orderDate;
      }
    });

    const rank = { ISSUE: 4, RED: 3, YELLOW: 2, GREEN: 1, CLOSED: 0 };
    return Object.values(map).map(g => {
      g.lines.sort((a, b) => (Number(a.sc.lineNo || a.sc.poLine || 99) - Number(b.sc.lineNo || b.sc.poLine || 99)) || String(a.sc.dueDate || '').localeCompare(String(b.sc.dueDate || '')));
      let worst = 'CLOSED';
      let earliestDue = '9999-99-99';
      let totalQty = 0, totalShipped = 0;
      g.lines.forEach(({ sc, info }) => {
        if (rank[info.light] > rank[worst]) worst = info.light;
        const d = /^\d{4}-\d{2}-\d{2}$/.test(sc.dueDate || '') ? sc.dueDate : '9999-99-99';
        if (info.light !== 'CLOSED' && d < earliestDue) earliestDue = d;
        totalQty = E.roundQty(totalQty + (Number(sc.qty) || 0));
        totalShipped = E.roundQty(totalShipped + (Number(sc.shippedQty) || 0));
      });
      if (earliestDue === '9999-99-99') {
        const dates = g.lines.map(x => x.sc.dueDate).filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d || '')).sort();
        earliestDue = dates[0] || '待排期';
      }
      g.light = worst;
      g.isClosed = worst === 'CLOSED';
      g.earliestDue = earliestDue;
      g.totalQty = totalQty;
      g.totalShipped = totalShipped;
      return g;
    }).sort((a, b) => {
      if (a.isClosed !== b.isClosed) return a.isClosed ? 1 : -1;
      return String(a.earliestDue).localeCompare(String(b.earliestDue)) || String(a.orderNo).localeCompare(String(b.orderNo));
    });
  }

  /* ==================== 3. 公開 7 天出貨提醒與出貨月曆 / 全部出貨搜尋 ==================== */
  function renderShipReminderBar(preAllocMap = null) {
    ensureCalendarTabAndPanel();
    const bar = document.getElementById('ship-reminder-bar');
    if (!bar) return;

    const allocMap = preAllocMap || computeGlobalOrderMaterialAllocations(false);
    const alerts = [];
    let hasOverdue = false;

    Object.values(S.schedules || {}).forEach(sc => {
      if (!sc) return;
      const info = getScheduleLightInfo(sc, allocMap);
      if (info.light === 'CLOSED') return;
      const diff = diffDaysFromToday(sc.dueDate);
      if (info.light === 'ISSUE' || (diff !== null && diff <= 7)) {
        if (diff !== null && diff < 0) hasOverdue = true;
        if (info.light === 'ISSUE') hasOverdue = true;
        alerts.push({ sc, info, diff: diff === null ? 999 : diff });
      }
    });

    if (alerts.length === 0) {
      bar.classList.add('hidden');
      return;
    }

    alerts.sort((a, b) => a.diff - b.diff || String(a.sc.schedId).localeCompare(String(b.sc.schedId)));
    bar.classList.remove('hidden');
    bar.classList.toggle('has-overdue', hasOverdue);

    const lightDot = { GREEN: '🟢', YELLOW: '🟡', RED: '🔴', ISSUE: '⚠️' };
    const titleTxt = hasOverdue ? '🚨 逾期 / 7天內' : '🔔 7天內';

    bar.innerHTML = `
      <div class="ship-reminder-head">
        <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
          <strong>${titleTxt} ${alerts.length} 批</strong>
        </div>
        <div style="display:flex; gap:6px; align-items:center;">
          <button type="button" class="btn btn-primary btn-sm" id="btn-rem-goto-cal">📅 日曆</button>
          <button type="button" class="btn btn-outline btn-sm" id="btn-rem-toggle">${CState.reminderCollapsed ? '展開' : '收合'}</button>
        </div>
      </div>
      <div class="ship-reminder-list ${CState.reminderCollapsed ? 'hidden' : ''}">
        ${alerts.map(({ sc, info, diff }) => {
          const lineTag = sc.poLine ? `#${sc.poLine}` : '';
          const dayTag = info.light === 'ISSUE' ? '異常'
            : (diff < 0 ? `逾期${Math.abs(diff)}天` : (diff === 0 ? '今天' : `${diff}天後`));
          const dayCls = (diff <= 0 || info.light === 'ISSUE') ? 'badge-red' : 'badge-yellow';
          return `
            <button type="button" class="ship-reminder-pill light-${info.light}" data-open-sched="${E.escapeHtml(sc.schedId)}">
              <span>${lightDot[info.light] || '⚪'}</span>
              <strong>${E.escapeHtml(getOrderNo(sc) + lineTag)}</strong>
              <span>${E.escapeHtml(sc.itemCode)}×${E.roundQty(Number(sc.qty) || 0)}</span>
              ${sc.invoiceNo ? `<span class="badge badge-blue">${E.escapeHtml(sc.invoiceNo)}</span>` : ''}
              <span class="badge ${dayCls}">${dayTag}</span>
            </button>`;
        }).join('')}
      </div>`;

    bar.querySelector('#btn-rem-goto-cal').addEventListener('click', () => {
      CState.readinessSubView = 'CALENDAR';
      switchTabSafe('readiness');
    });
    bar.querySelector('#btn-rem-toggle').addEventListener('click', () => {
      CState.reminderCollapsed = !CState.reminderCollapsed;
      renderShipReminderBar(allocMap);
    });
    bar.querySelectorAll('[data-open-sched]').forEach(btn => {
      btn.addEventListener('click', () => openOrderDetailModal(btn.dataset.openSched));
    });
  }

  function renderCalendarPanel() {
    CState.readinessSubView = 'CALENDAR';
    renderUnifiedReadinessPanel();
  }

  function renderCalendarGrid(bodyMount, allocMap) {
    const year = CState.calYear;
    const month = CState.calMonth;
    const firstDay = new Date(year, month, 1);
    const startDow = firstDay.getDay();
    const startDate = new Date(year, month, 1 - startDow);
    const todayStr = localTodayStr(0);

    const byDate = {};
    const upcomingList = [];

    Object.values(S.schedules || {}).forEach(sc => {
      if (!sc) return;
      const info = getScheduleLightInfo(sc, allocMap);
      if (info.light === 'CLOSED' && !CState.calShowClosed) return;
      if (/^\d{4}-\d{2}-\d{2}$/.test(sc.dueDate || '')) {
        if (!byDate[sc.dueDate]) byDate[sc.dueDate] = [];
        byDate[sc.dueDate].push({ sc, info });
      }
      if (info.light !== 'CLOSED') {
        const diff = diffDaysFromToday(sc.dueDate);
        if (info.light === 'ISSUE' || (diff !== null && diff <= 7)) {
          upcomingList.push({ sc, info, diff: diff === null ? 999 : diff });
        }
      }
    });

    Object.values(byDate).forEach(arr => {
      arr.sort((a, b) => {
        if ((a.info.light === 'CLOSED') !== (b.info.light === 'CLOSED')) return a.info.light === 'CLOSED' ? 1 : -1;
        return String(a.sc.schedId).localeCompare(String(b.sc.schedId));
      });
    });

    const lightIco = { GREEN: '🟢', YELLOW: '🟡', RED: '🔴', ISSUE: '⚠️', CLOSED: '✅' };
    const cellsHtml = [];
    for (let i = 0; i < 42; i++) {
      const d = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate() + i);
      const ymd = formatLocalYmd(d);
      const isOther = d.getMonth() !== month;
      const isToday = ymd === todayStr;
      const diff = diffDaysFromToday(ymd);
      const evs = byDate[ymd] || [];
      const hasOpenSoon = evs.some(x => x.info.light !== 'CLOSED') && diff !== null && diff >= 0 && diff <= 7;

      const evHtml = evs.map(({ sc, info }) => {
        const lineTag = sc.poLine ? `#${sc.poLine}` : '';
        const soonBell = (info.light !== 'CLOSED' && diff !== null && diff <= 7) ? '🔔' : '';
        const invPart = sc.invoiceNo ? `[${sc.invoiceNo}] ` : '';
        return `
          <button type="button" class="cal-ev ev-${info.light}" data-cal-sched="${E.escapeHtml(sc.schedId)}" title="${E.escapeHtml(getOrderNo(sc) + lineTag + ' ' + sc.itemCode + ' × ' + sc.qty)}">
            <div class="cal-ev-top">
              <span>${lightIco[info.light] || '⚪'}${soonBell} ${E.escapeHtml(info.label)}</span>
            </div>
            <div class="cal-ev-po">${E.escapeHtml(getOrderNo(sc) + lineTag)}</div>
            <div class="cal-ev-sub">${E.escapeHtml(invPart + sc.itemCode)}×${E.roundQty(Number(sc.qty) || 0)}</div>
          </button>`;
      }).join('');

      cellsHtml.push(`
        <div class="cal-cell ${isOther ? 'other-month' : ''} ${isToday ? 'is-today' : ''} ${hasOpenSoon ? 'in-week-alert' : ''}">
          <div class="cal-day-head">
            <span class="cal-day-num">${isToday ? `今天 ${d.getDate()}` : d.getDate()}</span>
            ${hasOpenSoon ? `<span class="cal-week-tag">7天內</span>` : ''}
          </div>
          ${evHtml}
        </div>`);
    }

    upcomingList.sort((a, b) => a.diff - b.diff);
    const hasAnyCalIssue = upcomingList.some(x => x.info.light === 'ISSUE') || Object.values(byDate).some(arr => arr.some(x => x.info.light === 'ISSUE'));

    bodyMount.innerHTML = `
      <div class="card">
        <div class="cal-toolbar">
          <div class="cal-nav-group">
            <button type="button" class="btn btn-outline btn-sm" id="cal-prev">◀</button>
            <span class="cal-month-title">${year} 年 ${month + 1} 月</span>
            <button type="button" class="btn btn-outline btn-sm" id="cal-next">▶</button>
            <button type="button" class="btn btn-outline btn-sm" id="cal-today">今天</button>
          </div>
          <div class="cal-legend">
            <span>🟢 足夠</span>
            <span>🟡 趕工</span>
            <span>🔴 缺料</span>
            ${hasAnyCalIssue ? `<span>⚠️ 異常</span>` : ''}
            <span>✅ 已出貨</span>
            <label style="display:inline-flex; align-items:center; gap:5px; cursor:pointer; font-weight:700; color:var(--text);">
              <input type="checkbox" id="cal-toggle-closed" ${CState.calShowClosed ? 'checked' : ''} />
              顯示已出貨
            </label>
          </div>
        </div>

        <div class="cal-grid-wrap">
          <div class="cal-grid">
            <div class="cal-dow sun">週日</div>
            <div class="cal-dow">週一</div>
            <div class="cal-dow">週二</div>
            <div class="cal-dow">週三</div>
            <div class="cal-dow">週四</div>
            <div class="cal-dow">週五</div>
            <div class="cal-dow sat">週六</div>
            ${cellsHtml.join('')}
          </div>
        </div>
      </div>

      <div class="card" style="margin-top:14px;">
        <h3 style="margin:0 0 10px;">🔔 ${hasAnyCalIssue ? '7天內 / 異常' : '7天內'}（${upcomingList.length}）</h3>
        ${upcomingList.length === 0 ? `<div class="empty-state">無急單</div>` : `
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>PO#LINE / INV</th><th>出貨日</th><th>狀態</th><th>型號</th><th class="num">出貨數(欠)</th><th>評估</th><th style="text-align:center;">詳情</th></tr></thead>
              <tbody>
                ${upcomingList.map(({ sc, info }) => {
                  const qty = E.roundQty(Number(sc.qty) || 0);
                  const ship = E.roundQty(Number(sc.shippedQty) || 0);
                  const rem = E.roundQty(Math.max(0, qty - ship));
                  return `
                    <tr>
                      <td><strong>${E.escapeHtml(getOrderNo(sc))}${sc.poLine ? '#' + E.escapeHtml(sc.poLine) : ''}</strong>${sc.invoiceNo ? `<div class="muted">${E.escapeHtml(sc.invoiceNo)}</div>` : ''}</td>
                      <td>${E.escapeHtml(sc.dueDate || '--')}</td>
                      <td>${formatCountdownBadge(sc.dueDate, false, info.light === 'ISSUE')}</td>
                      <td><strong>${E.escapeHtml(sc.itemCode)}</strong>${formatItemSpecHtml(S.items && S.items[sc.itemCode])}</td>
                      <td class="num"><strong>${qty}</strong> <span class="muted">(欠${rem})</span></td>
                      <td>${lightIco[info.light] || ''} ${E.escapeHtml(info.label)}</td>
                      <td style="text-align:center;"><button type="button" class="btn btn-outline btn-sm btn-icon-sq" data-cal-sched="${E.escapeHtml(sc.schedId)}" title="查看詳情">🔍</button></td>
                    </tr>`;
                }).join('')}
              </tbody>
            </table>
          </div>`}
      </div>`;

    bodyMount.querySelector('#cal-prev').addEventListener('click', () => {
      CState.calMonth--;
      if (CState.calMonth < 0) { CState.calMonth = 11; CState.calYear--; }
      renderCalendarGrid(bodyMount, allocMap);
    });
    bodyMount.querySelector('#cal-next').addEventListener('click', () => {
      CState.calMonth++;
      if (CState.calMonth > 11) { CState.calMonth = 0; CState.calYear++; }
      renderCalendarGrid(bodyMount, allocMap);
    });
    bodyMount.querySelector('#cal-today').addEventListener('click', () => {
      const n = new Date();
      CState.calYear = n.getFullYear();
      CState.calMonth = n.getMonth();
      renderCalendarGrid(bodyMount, allocMap);
    });
    bodyMount.querySelector('#cal-toggle-closed').addEventListener('change', e => {
      CState.calShowClosed = e.target.checked;
      renderCalendarGrid(bodyMount, allocMap);
    });
    bodyMount.querySelectorAll('[data-cal-sched]').forEach(btn => {
      btn.addEventListener('click', () => openOrderDetailModal(btn.dataset.calSched));
    });
  }

  function renderAllShipmentsSearch(bodyMount, allocMap) {
    const allEntries = Object.values(S.schedules || {})
      .filter(Boolean)
      .map(sc => {
        const info = getScheduleLightInfo(sc, allocMap);
        const pack = getOrderMaterialPack(sc, allocMap);
        const it = S.items && S.items[sc.itemCode];
        const matSearchTxt = (pack.rows || []).map(r => {
          const compTxt = Array.isArray(r.components) ? r.components.map(c => `${c.itemCode} ${c.lotNo} ${c.sourceNote || ''}`).join(' ') : '';
          return `${r.itemCode} ${r.lotNo} ${r.inDate || ''} ${compTxt}`;
        }).join(' ');
        const isClosed = info.light === 'CLOSED';
        const isIssue = info.light === 'ISSUE';
        return { sc, info, pack, it, matSearchTxt, isClosed, isIssue };
      })
      .sort((a, b) => {
        const da = /^\d{4}-\d{2}-\d{2}$/.test(a.sc.dueDate || '') ? a.sc.dueDate : '9999-99-99';
        const db = /^\d{4}-\d{2}-\d{2}$/.test(b.sc.dueDate || '') ? b.sc.dueDate : '9999-99-99';
        return da.localeCompare(db) || String(a.sc.schedId).localeCompare(String(b.sc.schedId));
      });

    const cntAll = allEntries.length;
    const cntOpen = allEntries.filter(x => !x.isClosed && !x.isIssue).length;
    const cntClosed = allEntries.filter(x => x.isClosed).length;
    const cntIssue = allEntries.filter(x => x.isIssue).length;

    if (cntIssue === 0 && CState.shipSearchStatus === 'ISSUE') CState.shipSearchStatus = 'ALL';

    bodyMount.innerHTML = `
      <div class="card">
        <div class="ship-search-grid-v7">
          <input type="date" id="ship-search-from" class="input" value="${E.escapeHtml(CState.shipSearchFrom)}" title="起始出貨日" />
          <span class="muted">～</span>
          <input type="date" id="ship-search-to" class="input" value="${E.escapeHtml(CState.shipSearchTo)}" title="結束出貨日" />
          <button type="button" class="btn btn-outline btn-sm" id="btn-ship-search-clear">清除</button>
          <button type="button" class="btn btn-outline btn-sm" id="btn-ship-search-csv">⬇️ 匯出CSV</button>
        </div>

        <div class="chip-group" id="ship-status-chips" style="margin-bottom:10px;">
          <button type="button" class="chip ${CState.shipSearchStatus === 'ALL' ? 'active' : ''}" data-sstat="ALL">全部 (${cntAll})</button>
          <button type="button" class="chip ${CState.shipSearchStatus === 'OPEN' ? 'active' : ''}" data-sstat="OPEN">📌 未出貨 (${cntOpen})</button>
          <button type="button" class="chip ${CState.shipSearchStatus === 'CLOSED' ? 'active' : ''}" data-sstat="CLOSED">✅ 已出貨 (${cntClosed})</button>
          ${cntIssue > 0 ? `<button type="button" class="chip chip-danger ${CState.shipSearchStatus === 'ISSUE' ? 'active' : ''}" data-sstat="ISSUE">⚠️ 異常 (${cntIssue})</button>` : ''}
        </div>

        <div id="ship-col-filter-bar" class="col-filter-active-bar hidden"></div>
        <div id="ship-search-summary" class="muted" style="font-size:0.84rem; margin-bottom:8px;"></div>
        <div class="table-wrap">
          <table class="data-table" id="ship-search-table">
            <thead>
              <tr>
                <th>狀態</th>
                <th>出貨日 / 接單日</th>
                <th>INVOICE / PO#LINE</th>
                <th>型號</th>
                <th class="num">已出 / 總數</th>
                <th>用料批號</th>
                <th style="text-align:center;">詳情</th>
              </tr>
            </thead>
            <tbody id="ship-search-tbody"></tbody>
          </table>
        </div>
      </div>`;

    const fromInp = bodyMount.querySelector('#ship-search-from');
    const toInp = bodyMount.querySelector('#ship-search-to');
    const table = bodyMount.querySelector('#ship-search-table');
    const tbody = bodyMount.querySelector('#ship-search-tbody');
    const sumEl = bodyMount.querySelector('#ship-search-summary');
    const filterBar = bodyMount.querySelector('#ship-col-filter-bar');
    let lastFiltered = [];

    const colDefs = [
      { idx: 0, key: 'status', label: '狀態' },
      { idx: 1, key: 'date', label: '出貨日 / 接單日' },
      { idx: 2, key: 'invPo', label: 'INVOICE / PO#LINE' },
      { idx: 3, key: 'item', label: '型號' },
      { idx: 4, key: 'qty', label: '已出 / 總數' },
      { idx: 5, key: 'lot', label: '用料批號' }
    ];
    const colLabelMap = Object.fromEntries(colDefs.map(d => [d.key, d.label]));

    const lightLabelMap = {
      CLOSED: `<span class="badge badge-blue">✅ 已出貨</span>`,
      GREEN: `<span class="badge badge-green">🟢 足夠</span>`,
      YELLOW: `<span class="badge badge-yellow">🟡 趕工</span>`,
      RED: `<span class="badge badge-red">🔴 缺料</span>`,
      ISSUE: `<span class="badge badge-red">⚠️ 異常</span>`
    };
    const lightTextMap = {
      CLOSED: '已出貨', GREEN: '足夠', YELLOW: '趕工', RED: '缺料', ISSUE: '異常'
    };

    const renderFilterBar = () => {
      const entries = Object.entries(CState.shipColFilters || {}).filter(([, v]) => String(v || '').trim());
      if (entries.length === 0) {
        filterBar.classList.add('hidden');
        filterBar.innerHTML = '';
        return;
      }
      filterBar.classList.remove('hidden');
      filterBar.innerHTML = entries.map(([k, v]) => `
        <span class="col-filter-chip">${E.escapeHtml(colLabelMap[k] || k)}：${E.escapeHtml(v)} <button type="button" data-sc-clr="${E.escapeHtml(k)}">✕</button></span>`).join('')
        + `<button type="button" class="btn btn-outline btn-sm" id="btn-sc-clr-all">清除</button>`;
      filterBar.querySelectorAll('[data-sc-clr]').forEach(btn => {
        btn.addEventListener('click', () => {
          delete CState.shipColFilters[btn.dataset.scClr];
          CState.shipSearchLimit = 80;
          renderFilteredRows();
        });
      });
      filterBar.querySelector('#btn-sc-clr-all').addEventListener('click', () => {
        CState.shipColFilters = {};
        CState.shipSearchLimit = 80;
        renderFilteredRows();
      });
    };

    const renderFilteredRows = () => {
      if (!CState.shipColFilters) CState.shipColFilters = {};
      decorateFilterableHeaders(table, colDefs, CState.shipColFilters, () => {
        CState.shipSearchLimit = 80;
        renderFilteredRows();
      });
      renderFilterBar();

      const cf = CState.shipColFilters;
      const st = CState.shipSearchStatus;
      const dFrom = CState.shipSearchFrom;
      const dTo = CState.shipSearchTo;

      lastFiltered = allEntries.filter(x => {
        const { sc, info, it, matSearchTxt } = x;
        if (st === 'OPEN' && (x.isClosed || x.isIssue)) return false;
        if (st === 'CLOSED' && !x.isClosed) return false;
        if (st === 'ISSUE' && !x.isIssue) return false;
        if (dFrom && (!/^\d{4}-\d{2}-\d{2}$/.test(sc.dueDate || '') || sc.dueDate < dFrom)) return false;
        if (dTo && (!/^\d{4}-\d{2}-\d{2}$/.test(sc.dueDate || '') || sc.dueDate > dTo)) return false;

        if (cf.status) {
          const sHay = `${lightTextMap[info.light] || info.label}`;
          if (!matchMultiKeywords(sHay, cf.status)) return false;
        }
        if (cf.date) {
          const dHay = `${sc.dueDate || '待排期'} ${sc.orderDate || ''}`;
          if (!matchMultiKeywords(dHay, cf.date)) return false;
        }
        if (cf.invPo) {
          const ipHay = `${sc.invoiceNo || ''} ${getOrderNo(sc)} ${sc.poLine ? '#' + sc.poLine : ''}`;
          if (!matchMultiKeywords(ipHay, cf.invPo)) return false;
        }
        if (cf.item) {
          const itHay = `${sc.itemCode} ${(it && it.name) || ''} ${sc.drawingNo || (it && it.drawingNo) || ''} ${sc.partNo || (it && it.partNo) || ''}`;
          if (!matchMultiKeywords(itHay, cf.item)) return false;
        }
        if (cf.qty) {
          const qtyV = E.roundQty(Number(sc.qty) || 0);
          const shipV = E.roundQty(Number(sc.shippedQty) || 0);
          if (!matchMultiKeywords(`${shipV}/${qtyV} ${shipV} ${qtyV}`, cf.qty)) return false;
        }
        if (cf.lot && !matchMultiKeywords(matSearchTxt, cf.lot)) return false;
        return true;
      });

      const fOpen = lastFiltered.filter(x => !x.isClosed).length;
      const fClosed = lastFiltered.filter(x => x.isClosed).length;
      const limit = CState.shipSearchLimit || 80;
      sumEl.innerHTML = `共 <strong>${lastFiltered.length}</strong> 筆（未出 ${fOpen} / 已出 ${fClosed}）`;

      if (lastFiltered.length === 0) {
        tbody.innerHTML = `<tr><td colspan="7" class="empty-state">查無訂單</td></tr>`;
        return;
      }

      const slice = lastFiltered.slice(0, limit);
      const moreRow = lastFiltered.length > limit
        ? `<tr class="load-more-row"><td colspan="7"><button type="button" class="btn btn-outline btn-sm" id="btn-ship-more">更多（+${lastFiltered.length - limit}）</button></td></tr>`
        : '';

      tbody.innerHTML = slice.map(({ sc, info, pack, it }) => {
        const qty = E.roundQty(Number(sc.qty) || 0);
        const shipped = E.roundQty(Number(sc.shippedQty) || 0);
        const rows = pack.rows || [];
        const lotTagsHtml = rows.length === 0
          ? `<span class="muted">--</span>`
          : rows.slice(0, 2).map(r => {
              const isShort = r.role === 'SHORTAGE' || r.lotNo === '待補進貨批號' || r.lotNo === '缺料';
              const cls = r.role === 'FG_STOCK' ? 'is-fg' : (isShort ? 'is-short' : '');
              const clickAttr = (!isShort && r.lotNo && r.lotNo !== '--') ? `data-pick-lot="${E.escapeHtml(r.lotNo)}" title="篩選批號 ${E.escapeHtml(r.lotNo)}"` : '';
              const labelTxt = isShort ? `${E.escapeHtml(r.itemCode)}: 缺 ${r.qty}` : `${E.escapeHtml(r.itemCode)}: ${E.escapeHtml(r.lotNo)} (${r.qty})`;
              return `<span class="lot-chip-mini ${cls} ${clickAttr ? 'clickable' : ''}" ${clickAttr}>${labelTxt}</span>`;
            }).join('') + (rows.length > 2 ? `<span class="lot-chip-mini clickable" data-sopen="${E.escapeHtml(sc.schedId)}" title="查看全部 ${rows.length} 筆用料">＋${rows.length - 2}</span>` : '');

        const invBlock = sc.invoiceNo
          ? `<div class="ship-inv-main">${E.escapeHtml(sc.invoiceNo)}</div>`
          : `<div class="ship-inv-main is-empty">--</div>`;
        const poLineStr = `${getOrderNo(sc)}${sc.poLine ? '#' + sc.poLine : ''}`;

        return `
          <tr>
            <td>${lightLabelMap[info.light] || info.label}</td>
            <td><strong>${E.escapeHtml(sc.dueDate || '待排期')}</strong>${sc.orderDate ? `<div class="muted" style="font-size:0.75rem;">接單 ${E.escapeHtml(sc.orderDate)}</div>` : ''}</td>
            <td>${invBlock}<div class="ship-po-sub">${E.escapeHtml(poLineStr)}</div></td>
            <td><strong>${E.escapeHtml(sc.itemCode)}</strong>${formatItemSpecHtml(it || { drawingNo: sc.drawingNo, partNo: sc.partNo })}</td>
            <td class="num"><strong>${shipped}</strong> / ${qty}</td>
            <td style="max-width:340px;">${lotTagsHtml}</td>
            <td style="text-align:center;"><button type="button" class="btn btn-outline btn-sm btn-icon-sq" data-sopen="${E.escapeHtml(sc.schedId)}" title="查看詳情">🔍</button></td>
          </tr>`;
      }).join('') + moreRow;

      tbody.querySelectorAll('[data-sopen]').forEach(btn => {
        btn.addEventListener('click', () => openOrderDetailModal(btn.dataset.sopen));
      });
      tbody.querySelectorAll('[data-pick-lot]').forEach(el => {
        el.addEventListener('click', () => {
          const lot = el.dataset.pickLot;
          CState.shipColFilters.lot = lot;
          CState.shipSearchStatus = 'ALL';
          CState.shipSearchLimit = 80;
          bodyMount.querySelectorAll('[data-sstat]').forEach(b => b.classList.toggle('active', b.dataset.sstat === 'ALL'));
          renderFilteredRows();
          E.showToast(`已篩出批號 ${lot}`, 'info');
        });
      });
      const moreBtn = tbody.querySelector('#btn-ship-more');
      if (moreBtn) {
        moreBtn.addEventListener('click', () => {
          CState.shipSearchLimit = limit + 100;
          renderFilteredRows();
        });
      }
    };

    fromInp.addEventListener('change', () => { CState.shipSearchFrom = fromInp.value; CState.shipSearchLimit = 80; renderFilteredRows(); });
    toInp.addEventListener('change', () => { CState.shipSearchTo = toInp.value; CState.shipSearchLimit = 80; renderFilteredRows(); });
    bodyMount.querySelectorAll('[data-sstat]').forEach(btn => {
      btn.addEventListener('click', () => {
        CState.shipSearchStatus = btn.dataset.sstat;
        CState.shipSearchLimit = 80;
        bodyMount.querySelectorAll('[data-sstat]').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        renderFilteredRows();
      });
    });
    bodyMount.querySelector('#btn-ship-search-clear').addEventListener('click', () => {
      CState.shipColFilters = {};
      CState.shipSearchKw = '';
      CState.shipSearchStatus = 'ALL';
      CState.shipSearchFrom = '';
      CState.shipSearchTo = '';
      CState.shipSearchLimit = 80;
      renderAllShipmentsSearch(bodyMount, allocMap);
    });
    bodyMount.querySelector('#btn-ship-search-csv').addEventListener('click', () => {
      const headers = ['狀態', '出貨日', '接單日', 'INVOICE', 'PO', 'LINE', '型號', '圖號', '料號', '已出數', '訂單數', '使用用料與批號', '備註'];
      const esc = (v) => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`;
      const csvLines = [headers.map(esc).join(',')];
      lastFiltered.forEach(({ sc, info, pack, it }) => {
        const lotsTxt = (pack.rows || []).map(r => `${r.itemCode}[${r.lotNo}:${r.inDate}]x${r.qty}`).join(' | ');
        csvLines.push([
          info.light === 'CLOSED' ? '已出貨' : info.label,
          sc.dueDate || '', sc.orderDate || '', sc.invoiceNo || '', getOrderNo(sc), sc.poLine || '',
          sc.itemCode, sc.drawingNo || (it && it.drawingNo) || '', sc.partNo || (it && it.partNo) || '',
          E.roundQty(Number(sc.shippedQty) || 0), E.roundQty(Number(sc.qty) || 0), lotsTxt, sc.note || ''
        ].map(esc).join(','));
      });
      const blob = new Blob(['\uFEFF' + csvLines.join('\n')], { type: 'text/csv;charset=utf-8;' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `出貨查詢與用料紀錄_${localTodayStr(0)}.csv`;
      a.click();
    });

    renderFilteredRows();
  }

  /* ==================== 4. 零組件追溯 (O(1) 索引版)、修改、補扣與批號追溯連動 ==================== */
  function isComponentDeductedActive(comp) {
    if (!comp || !comp.deductedTxId) return false;
    const tx = S.transactions && S.transactions[comp.deductedTxId];
    return Boolean(tx && tx.status === 'ACTIVE');
  }

  function findInboundInfoForLot(itemCode, lotNo) {
    const code = String(itemCode || '').trim();
    const lot = String(lotNo || '').trim();
    if (!code || !lot || lot === '--' || lot === '待補進貨批號' || lot === '缺料' || lot === '無批號' || lot === '目前無批號') return null;

    if (lot === 'INIT' || lot === 'WH-INIT' || lot === 'WH-前期餘額') {
      return {
        typeLabel: '📦 期初庫存',
        inDate: '期初餘額',
        qty: 0,
        sourceText: lot === 'INIT' ? '現場期初庫存' : '庫房期初／前期餘額',
        txIds: [],
        isWorklog: false
      };
    }

    ensureIndexes();
    const txs = Idx.txByItemLot.get(`${code}||${lot.toLowerCase()}`) || [];
    const sources = txs.filter(tx =>
      tx.txType === 'INBOUND' ||
      (tx.txType === 'WORKLOG' && tx.isFinalStep) ||
      (tx.txType === 'ADJUST' && Number(tx.goodQty) > 0)
    ).sort((a, b) => String(a.txDate || '9999').localeCompare(String(b.txDate || '9999')));

    if (sources.length === 0) return null;

    const auditByRef = ensureAuditIndex();
    const first = sources[0];
    const totalQty = E.roundQty(sources.reduce((acc, t) => acc + (Number(t.goodQty) || 0), 0));
    const locSet = new Set(sources.map(t => t.location === 'WH' ? '🏬庫房' : '🏭現場'));
    const genericOps = new Set(['管理員', '操作員', '展示管理員', '系統自動結案', '現場盤點', '庫房盤點']);
    const detailParts = [];
    sources.forEach(t => {
      const aud = auditByRef.get(t.txId);
      if (t.sourceFile) detailParts.push(t.sourceFile);
      else if (aud && aud.customerOrTarget && !genericOps.has(aud.customerOrTarget)) detailParts.push(aud.customerOrTarget);
      else if (t.txType === 'WORKLOG' && t.stepName) detailParts.push(t.stepName);
      else if (t.operatorAlias && !genericOps.has(t.operatorAlias)) detailParts.push(t.operatorAlias);
    });
    const uniqDetails = Array.from(new Set(detailParts.filter(Boolean)));
    const typeLabel = first.txType === 'WORKLOG' ? '⚙️ 報工' : (first.txType === 'ADJUST' ? '⚖️ 盤點' : '📥 進貨');

    return {
      typeLabel,
      inDate: first.txDate || '--',
      qty: totalQty,
      sourceText: `${Array.from(locSet).join('/')}${uniqDetails.length ? '｜' + uniqDetails.join('、') : ''}`,
      txIds: sources.map(t => t.txId),
      isWorklog: first.txType === 'WORKLOG'
    };
  }

  function formatCleanSourceText(raw) {
    if (!raw) return '--';
    const parts = String(raw)
      .replace(/📥\s*進貨入庫/g, '📥 進貨')
      .replace(/⚙️\s*報工產出/g, '⚙️ 報工')
      .replace(/⚖️\s*盤點補入/g, '⚖️ 盤點')
      .replace(/📦\s*期初庫存/g, '📦 期初')
      .replace(/（入庫[^）]*）/g, '')
      .split(/[｜|]/)
      .map(s => s.trim())
      .filter(s => s && !/^(管理員|操作員|展示管理員|系統自動結案|現場盤點|庫房盤點)$/.test(s));
    return parts.join(' · ') || '--';
  }

  function resolveComponentsForBreakdownRow(row) {
    if (!row || !row.itemCode) return { mode: 'NONE', modeLabel: '無資料', selfInbound: null, items: [] };
    ensureIndexes();
    const code = String(row.itemCode).trim();
    const lot = String(row.lotNo || '').trim();
    const lotLow = lot.toLowerCase();
    const selfInbound = findInboundInfoForLot(code, lot);

    if (Array.isArray(row.components) && row.components.length > 0) {
      return {
        mode: 'MANUAL',
        modeLabel: '手動設定',
        selfInbound,
        items: row.components.map(c => {
          const liveIn = findInboundInfoForLot(c.itemCode, c.lotNo);
          return {
            itemCode: c.itemCode,
            lotNo: c.lotNo || '--',
            inDate: c.inDate || (liveIn ? liveIn.inDate : '--'),
            qty: E.roundQty(Number(c.qty) || 0),
            sourceText: c.sourceNote || (liveIn ? `${liveIn.typeLabel}｜${liveIn.sourceText}` : '手動填寫'),
            subHint: '',
            txIds: liveIn ? liveIn.txIds : [],
            deductedTxId: isComponentDeductedActive(c) ? c.deductedTxId : '',
            liveIn
          };
        })
      };
    }

    const wkList = Idx.worklogsByItemLot.get(`${code}||${lotLow}`) || [];
    const consumedMap = {};
    let wkTotalGood = 0;
    for (let i = 0; i < wkList.length; i++) {
      const wk = wkList[i];
      if (wk.isFinalStep) wkTotalGood = E.roundQty(wkTotalGood + (Number(wk.goodQty) || 0));
      const cLots = Array.isArray(wk.consumedLots) ? wk.consumedLots : Object.values(wk.consumedLots || {});
      cLots.forEach(cl => {
        if (!cl || !cl.itemCode) return;
        const q = E.roundQty(Number(cl.qty) || 0);
        if (q <= 0.0001) return;
        const k = `${cl.itemCode}||${cl.lotNo || '--'}`;
        if (!consumedMap[k]) consumedMap[k] = { itemCode: cl.itemCode, lotNo: cl.lotNo || '--', qty: 0, wkIds: [] };
        consumedMap[k].qty = E.roundQty(consumedMap[k].qty + q);
        if (wk.txId && !consumedMap[k].wkIds.includes(wk.txId)) consumedMap[k].wkIds.push(wk.txId);
      });
    }

    const wkItems = Object.values(consumedMap);
    if (wkItems.length > 0) {
      return {
        mode: 'WORKLOG',
        modeLabel: `報工紀錄${wkTotalGood > 0 ? `（產出 ${wkTotalGood}）` : ''}`,
        selfInbound,
        items: wkItems.map(ci => {
          const liveIn = findInboundInfoForLot(ci.itemCode, ci.lotNo);
          let subHint = '';
          if (liveIn && liveIn.isWorklog) {
            const subWks = Idx.worklogsByItemLot.get(`${ci.itemCode}||${String(ci.lotNo).toLowerCase()}`) || [];
            const subLots = [];
            subWks.forEach(sw => {
              const arr = Array.isArray(sw.consumedLots) ? sw.consumedLots : Object.values(sw.consumedLots || {});
              arr.forEach(sc => { if (sc && sc.itemCode) subLots.push(`${sc.itemCode}:${sc.lotNo}(${sc.qty})`); });
            });
            if (subLots.length) subHint = `底層用料：${subLots.slice(0, 4).join('、')}`;
          }
          return {
            itemCode: ci.itemCode,
            lotNo: ci.lotNo,
            inDate: liveIn ? liveIn.inDate : '--',
            qty: ci.qty,
            sourceText: liveIn
              ? `${liveIn.typeLabel}｜${liveIn.sourceText}${liveIn.qty > 0 ? `（入庫 ${liveIn.qty}）` : ''}`
              : `報工單 ${ci.wkIds.join(', ')}（無進貨單）`,
            subHint,
            txIds: liveIn ? liveIn.txIds : [],
            deductedTxId: ci.wkIds[0] || '',
            liveIn
          };
        })
      };
    }

    const bom = S.boms && S.boms[code];
    const bomSteps = getBomSteps(bom);
    if (bomSteps.length > 0) {
      const bomMap = {};
      const rowQty = E.roundQty(Number(row.qty) || 0);
      bomSteps.forEach(st => {
        getStepInputs(st).forEach(inp => {
          if (!inp || !inp.itemCode || Number(inp.qtyPerUnit) <= 0) return;
          bomMap[inp.itemCode] = E.roundQty((bomMap[inp.itemCode] || 0) + E.roundQty(rowQty * Number(inp.qtyPerUnit)));
        });
      });
      const bomKeys = Object.keys(bomMap);
      if (bomKeys.length > 0) {
        return {
          mode: 'BOM_REF',
          modeLabel: 'BOM 推估',
          selfInbound,
          items: bomKeys.map(mCode => {
            const recentLots = getInboundLotsFifoForMaterial(mCode);
            const hint = recentLots.length
              ? `庫存批號：${recentLots.slice(0, 2).map(l => `${l.lotNo}(${l.inDate})`).join('、')}`
              : '無庫存批號';
            return {
              itemCode: mCode,
              lotNo: '目前無批號',
              inDate: '--',
              qty: bomMap[mCode],
              sourceText: hint,
              subHint: '',
              txIds: [],
              deductedTxId: '',
              liveIn: null
            };
          })
        };
      }
    }

    return { mode: 'DIRECT', modeLabel: '無下階', selfInbound, items: [] };
  }

  function openEditMaterialBreakdownModal(schedId) {
    if (!S.auth.isAuthorized) return E.showToast('請先登入', 'error');
    const sc = S.schedules && S.schedules[schedId];
    if (!sc) return E.showToast('查無訂單', 'error');

    const currentRows = computeOrderMaterialFifo(sc).map(r => ({ ...r }));
    const itemOptsHtml = buildItemOptionsHtml(null, '', 'DUAL');

    const wrap = document.createElement('div');
    wrap.className = 'wms-modal-backdrop';
    wrap.innerHTML = `
      <div class="wms-modal wide">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
          <h3 style="margin:0;">🧾 修改用料批號：${E.escapeHtml(getOrderNo(sc))} (${E.escapeHtml(sc.itemCode)})</h3>
          <button type="button" class="btn btn-outline btn-sm" id="mb-close-x">✕</button>
        </div>

        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
          <strong style="font-size:0.86rem;">料號 / 批號 / 日期 / 用量</strong>
          <div style="display:flex; gap:6px;">
            <button type="button" class="btn btn-outline btn-sm" id="btn-mb-reset-fifo">↺ 自動配批</button>
            <button type="button" class="btn btn-outline btn-sm" id="btn-mb-add-row">＋ 新增</button>
          </div>
        </div>
        <div id="mb-rows-wrap"></div>
        <div class="wms-modal-actions">
          <button type="button" class="btn btn-outline" id="mb-cancel">取消</button>
          <button type="button" class="btn btn-primary" id="mb-save">💾 儲存</button>
        </div>
      </div>`;

    document.body.appendChild(wrap);
    const rowsWrap = wrap.querySelector('#mb-rows-wrap');

    const appendMatRow = (r = null) => {
      const row = document.createElement('div');
      row.className = 'mat-edit-row';
      row.innerHTML = `
        <select class="input mb-item">${itemOptsHtml}</select>
        <div class="mb-lot-slot"></div>
        <input type="text" class="input mb-date" value="${E.escapeHtml((r && r.inDate) || '')}" placeholder="進貨日" />
        <input type="number" class="input mb-qty" step="0.0001" min="0.0001" value="${r ? r.qty : 1}" placeholder="用量" />
        <button type="button" class="btn btn-danger btn-sm btn-mb-del">✕</button>`;

      const itemSel = row.querySelector('.mb-item');
      const dateInp = row.querySelector('.mb-date');
      if (r && r.itemCode && selectHasValue(itemSel, r.itemCode)) itemSel.value = r.itemCode;

      const buildLotOpts = (code) => getInboundLotsFifoForMaterial(code).map(l => ({
        value: l.lotNo, label: l.lotNo, display: l.lotNo, inDate: l.inDate,
        badge: `${l.inDate}｜${l.qty}`, badgeCls: 'badge-green',
        searchText: `${l.lotNo} ${l.inDate} ${code}`.toLowerCase()
      }));

      const lotCombo = mountSearchCombo(row.querySelector('.mb-lot-slot'), {
        allowCustom: true, value: (r && r.lotNo) || '', placeholder: '選進貨批號或手打',
        options: buildLotOpts(itemSel.value),
        onChange: (val, opt) => { if (opt && opt.inDate) dateInp.value = opt.inDate; }
      });

      itemSel.addEventListener('change', () => lotCombo.setOptions(buildLotOpts(itemSel.value)));
      row._savedComponents = (r && Array.isArray(r.components)) ? r.components : null;
      row._savedSourceNote = (r && r.sourceNote) ? r.sourceNote : '';
      row.querySelector('.btn-mb-del').addEventListener('click', () => row.remove());
      rowsWrap.appendChild(row);
      scanAndEnhanceAllControls(row);
    };

    (currentRows.length ? currentRows : [null]).forEach(appendMatRow);
    wrap.querySelector('#btn-mb-add-row').addEventListener('click', () => appendMatRow(null));

    const close = () => wrap.remove();
    wrap.querySelector('#mb-close-x').addEventListener('click', close);
    wrap.querySelector('#mb-cancel').addEventListener('click', close);

    wrap.querySelector('#btn-mb-reset-fifo').addEventListener('click', async () => {
      if (!confirm('恢復自動配批？')) return;
      const ts = serverNow(), logId = genId('LOGM'), qId = genId('QM');
      const logRec = { logId, action: 'SCHED_MAT_RESET', refTxId: schedId, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason: '還原用料批號為自動 FIFO', serverTime: ts };
      await commitMultiPath({
        [`public_view/schedules/${schedId}/materialBreakdown`]: null,
        [`public_view/schedules/${schedId}/manualOverride`]: false,
        [`public_view/schedules/${schedId}/snapshotSource`]: null,
        [`private_console/audit_logs/${logId}`]: logRec,
        [`private_console/sync_queue/${qId}`]: logRec,
        'private_console/sync_flags/mirrorDirty': true
      });
      close();
      E.showToast('已恢復', 'success');
      openOrderDetailModal(schedId);
    });

    wrap.querySelector('#mb-save').addEventListener('click', async () => {
      if (!resolveAllCalcInputs(wrap)) return;
      const list = [];
      for (const rEl of rowsWrap.querySelectorAll('.mat-edit-row')) {
        const itemCode = rEl.querySelector('.mb-item').value;
        const lotInp = rEl.querySelector('.mb-lot-slot .wms-combo-input');
        const lotNo = lotInp ? lotInp.value.trim() : '';
        const inDate = rEl.querySelector('.mb-date').value.trim() || '--';
        const qty = E.roundQty(parseNumOrExpr(rEl.querySelector('.mb-qty').value, 0));
        if (itemCode && qty > 0) {
          const entry = { itemCode, lotNo: lotNo || '未指定批號', inDate, qty, role: itemCode === sc.itemCode ? 'FG_STOCK' : 'RAW' };
          if (rEl._savedComponents && rEl._savedComponents.length) entry.components = rEl._savedComponents;
          if (rEl._savedSourceNote) entry.sourceNote = rEl._savedSourceNote;
          list.push(entry);
        }
      }
      const ts = serverNow(), logId = genId('LOGM'), qId = genId('QM');
      const logRec = { logId, action: 'SCHED_MAT_EDIT', refTxId: schedId, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason: `手動修正訂單用料批號（共 ${list.length} 筆）`, serverTime: ts };
      try {
        await commitMultiPath({
          [`public_view/schedules/${schedId}/materialBreakdown`]: list,
          [`public_view/schedules/${schedId}/manualOverride`]: true,
          [`public_view/schedules/${schedId}/snapshotSource`]: 'MANUAL_EDIT',
          [`private_console/audit_logs/${logId}`]: logRec,
          [`private_console/sync_queue/${qId}`]: logRec,
          'private_console/sync_flags/mirrorDirty': true
        });
        close();
        E.showToast('已儲存', 'success');
        openOrderDetailModal(schedId);
      } catch (err) { E.showToast('儲存失敗：' + err.message, 'error'); }
    });
  }

  function openEditRowComponentsModal(schedId, rowIdx) {
    if (!S.auth.isAuthorized) return E.showToast('請先登入', 'error');
    const sc = S.schedules && S.schedules[schedId];
    if (!sc) return E.showToast('查無訂單', 'error');

    const baseRows = computeOrderMaterialFifo(sc).map(r => {
      const copy = { ...r };
      if (Array.isArray(r.components)) copy.components = r.components.map(c => ({ ...c }));
      else delete copy.components;
      return copy;
    });
    const targetRow = baseRows[rowIdx];
    if (!targetRow) return E.showToast('查無明細', 'error');

    const resolved = resolveComponentsForBreakdownRow(targetRow);
    const initComps = resolved.items.map(c => ({
      itemCode: c.itemCode,
      lotNo: (c.lotNo === '待補填實際批號' || c.lotNo === '目前無批號') ? '' : c.lotNo,
      inDate: c.inDate === '--' ? '' : c.inDate,
      sourceNote: (resolved.mode === 'BOM_REF') ? '' : (c.sourceText || ''),
      qty: c.qty,
      deductedTxId: resolved.mode === 'MANUAL' ? (c.deductedTxId || '') : ''
    }));

    const itemOptsHtml = buildItemOptionsHtml(null, '', 'DUAL');
    const wrap = document.createElement('div');
    wrap.className = 'wms-modal-backdrop';
    wrap.innerHTML = `
      <div class="wms-modal wide">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
          <h3 style="margin:0;">🔩 修改零組件：${E.escapeHtml(targetRow.itemCode)}</h3>
          <button type="button" class="btn btn-outline btn-sm" id="rc-close-x">✕</button>
        </div>

        <div class="form-row-4">
          <div><label>成品批號</label><input type="text" id="rc-self-lot" class="input" value="${E.escapeHtml(targetRow.lotNo || '')}" /></div>
          <div><label>產出／進貨日</label><input type="text" id="rc-self-date" class="input" value="${E.escapeHtml(targetRow.inDate || '')}" placeholder="YYYY-MM-DD" /></div>
          <div><label>本批用量</label><input type="number" id="rc-self-qty" class="input" min="0.0001" step="0.0001" value="${targetRow.qty}" /></div>
          <div><label>來源 / 備註</label><input type="text" id="rc-self-src" class="input" value="${E.escapeHtml(targetRow.sourceNote || '')}" placeholder="如：現場報工、外購廠商" /></div>
        </div>

        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; margin:12px 0 8px;">
          <strong style="font-size:0.86rem;">零組件（型號 / 批號 / 日期 / 來源 / 用量）</strong>
          <div style="display:flex; gap:6px; flex-wrap:wrap;">
            <button type="button" class="btn btn-outline btn-sm" id="btn-rc-from-bom">🧩 帶入 BOM</button>
            <button type="button" class="btn btn-outline btn-sm" id="btn-rc-from-wk">🔄 抓報工</button>
            <button type="button" class="btn btn-outline btn-sm" id="btn-rc-add">＋ 新增</button>
          </div>
        </div>
        <div id="rc-rows-wrap"></div>

        <div style="margin-top:10px; padding:8px 10px; background:#fef2f2; border:1px solid #fecaca; border-radius:8px;">
          <label style="display:inline-flex; align-items:center; gap:7px; font-size:0.84rem; font-weight:700; color:#991b1b; cursor:pointer; margin:0;">
            <input type="checkbox" id="rc-auto-deduct" />
            儲存時扣零組件庫存
          </label>
        </div>

        <div class="wms-modal-actions" style="justify-content:space-between;">
          <button type="button" class="btn btn-outline btn-sm" id="btn-rc-clear">↺ 自動追溯</button>
          <div style="display:flex; gap:8px;">
            <button type="button" class="btn btn-outline" id="rc-cancel">取消</button>
            <button type="button" class="btn btn-primary" id="rc-save">💾 儲存</button>
          </div>
        </div>
      </div>`;

    document.body.appendChild(wrap);
    const rowsWrap = wrap.querySelector('#rc-rows-wrap');
    const selfLotInp = wrap.querySelector('#rc-self-lot');
    const selfQtyInp = wrap.querySelector('#rc-self-qty');

    const appendCompRow = (c = null) => {
      const rowEl = document.createElement('div');
      rowEl.className = 'comp-edit-row';
      rowEl._deductedTxId = (c && c.deductedTxId) || '';
      rowEl._origSig = c ? `${c.itemCode}||${c.lotNo}||${E.roundQty(Number(c.qty) || 0)}` : '';
      rowEl.innerHTML = `
        <select class="input rc-item">${itemOptsHtml}</select>
        <div class="rc-lot-slot"></div>
        <input type="text" class="input rc-date" value="${E.escapeHtml((c && c.inDate) || '')}" placeholder="進貨日" />
        <input type="text" class="input rc-src" value="${E.escapeHtml((c && c.sourceNote) || '')}" placeholder="廠商 / 來源" />
        <input type="number" class="input rc-qty" min="0.0001" step="0.0001" value="${c ? c.qty : 1}" placeholder="用量" />
        <button type="button" class="btn btn-danger btn-sm rc-del" title="${rowEl._deductedTxId ? '已扣帳，刪除需至流水帳作廢' : '刪除此列'}">✕</button>`;

      const itemSel = rowEl.querySelector('.rc-item');
      const dateInp = rowEl.querySelector('.rc-date');
      const srcInp = rowEl.querySelector('.rc-src');
      if (c && c.itemCode && selectHasValue(itemSel, c.itemCode)) itemSel.value = c.itemCode;

      const buildLotOpts = (code) => {
        const fifo = getInboundLotsFifoForMaterial(code);
        const hist = getSmartLotOptions(code, 'WH', true);
        const seen = new Set();
        const merged = [];
        fifo.forEach(l => {
          seen.add(l.lotNo);
          merged.push({ value: l.lotNo, label: l.lotNo, display: l.lotNo, inDate: l.inDate, badge: `${l.inDate}｜${l.qty}`, badgeCls: 'badge-green', searchText: `${l.lotNo} ${l.inDate} ${code}`.toLowerCase() });
        });
        hist.forEach(h => {
          if (seen.has(h.value)) return;
          seen.add(h.value);
          merged.push(h);
        });
        return merged;
      };

      const lotCombo = mountSearchCombo(rowEl.querySelector('.rc-lot-slot'), {
        allowCustom: true, value: (c && c.lotNo) || '', placeholder: '選批號或手打',
        options: buildLotOpts(itemSel.value),
        onChange: (val, opt) => {
          const info = findInboundInfoForLot(itemSel.value, val);
          if (info) {
            if (info.inDate && info.inDate !== '--') dateInp.value = info.inDate;
            if (info.sourceText) srcInp.value = `${info.typeLabel}｜${info.sourceText}`;
          } else if (opt && opt.inDate) {
            dateInp.value = opt.inDate;
          }
        }
      });

      itemSel.addEventListener('change', () => lotCombo.setOptions(buildLotOpts(itemSel.value)));
      rowEl.querySelector('.rc-del').addEventListener('click', () => rowEl.remove());
      rowsWrap.appendChild(rowEl);
      scanAndEnhanceAllControls(rowEl);
    };

    if (initComps.length > 0) initComps.forEach(appendCompRow);
    else appendCompRow(null);

    wrap.querySelector('#btn-rc-add').addEventListener('click', () => appendCompRow(null));
    wrap.querySelector('#btn-rc-from-bom').addEventListener('click', () => {
      const bom = S.boms && S.boms[targetRow.itemCode];
      const bomSteps = getBomSteps(bom);
      if (!bomSteps.length) {
        return E.showToast(`${targetRow.itemCode} 還沒建 BOM`, 'error');
      }
      const qBase = E.roundQty(parseNumOrExpr(selfQtyInp.value, targetRow.qty || 1));
      const map = {};
      bomSteps.forEach(st => {
        getStepInputs(st).forEach(inp => {
          if (inp.itemCode && Number(inp.qtyPerUnit) > 0) {
            map[inp.itemCode] = E.roundQty((map[inp.itemCode] || 0) + E.roundQty(qBase * Number(inp.qtyPerUnit)));
          }
        });
      });
      const keys = Object.keys(map);
      if (!keys.length) return E.showToast('BOM 無原料', 'error');
      rowsWrap.innerHTML = '';
      keys.forEach(k => appendCompRow({ itemCode: k, lotNo: '', inDate: '', sourceNote: '', qty: map[k] }));
      E.showToast(`已帶入 ${keys.length} 項`, 'success');
    });

    wrap.querySelector('#btn-rc-from-wk').addEventListener('click', () => {
      const probe = { itemCode: targetRow.itemCode, lotNo: selfLotInp.value.trim(), qty: parseNumOrExpr(selfQtyInp.value, targetRow.qty) };
      const res = resolveComponentsForBreakdownRow(probe);
      if (res.mode !== 'WORKLOG' || !res.items.length) {
        return E.showToast(`查無「${probe.lotNo}」報工`, 'error');
      }
      rowsWrap.innerHTML = '';
      res.items.forEach(ci => appendCompRow({
        itemCode: ci.itemCode, lotNo: ci.lotNo,
        inDate: ci.inDate === '--' ? '' : ci.inDate,
        sourceNote: ci.sourceText || '', qty: ci.qty
      }));
      E.showToast(`已帶入 ${res.items.length} 項`, 'success');
    });

    const close = () => wrap.remove();
    wrap.querySelector('#rc-close-x').addEventListener('click', close);
    wrap.querySelector('#rc-cancel').addEventListener('click', close);

    wrap.querySelector('#btn-rc-clear').addEventListener('click', async () => {
      if (!confirm('恢復自動追溯？')) return;
      delete baseRows[rowIdx].components;
      delete baseRows[rowIdx].sourceNote;
      const ts = serverNow(), logId = genId('LOGC'), qId = genId('QC');
      const logRec = { logId, action: 'SCHED_COMP_RESET', refTxId: schedId, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: targetRow.itemCode, reason: `清除 ${targetRow.itemCode} 手動零組件鎖定`, serverTime: ts };
      try {
        await commitMultiPath({
          [`public_view/schedules/${schedId}/materialBreakdown`]: baseRows,
          [`private_console/audit_logs/${logId}`]: logRec,
          [`private_console/sync_queue/${qId}`]: logRec,
          'private_console/sync_flags/mirrorDirty': true
        });
        close();
        E.showToast('已恢復', 'success');
        openOrderDetailModal(schedId, `${schedId}__${rowIdx}`);
      } catch (err) { E.showToast('操作失敗：' + err.message, 'error'); }
    });

    wrap.querySelector('#rc-save').addEventListener('click', async () => {
      if (!resolveAllCalcInputs(wrap)) return;
      const compList = [];
      for (const rEl of rowsWrap.querySelectorAll('.comp-edit-row')) {
        const cCode = rEl.querySelector('.rc-item').value;
        const lotInp = rEl.querySelector('.rc-lot-slot .wms-combo-input');
        const cLot = lotInp ? lotInp.value.trim() : '';
        const cDate = rEl.querySelector('.rc-date').value.trim() || '--';
        const cSrc = rEl.querySelector('.rc-src').value.trim();
        const cQty = E.roundQty(parseNumOrExpr(rEl.querySelector('.rc-qty').value, 0));
        if (cCode && cQty > 0) {
          const itemObj = { itemCode: cCode, lotNo: cLot || '未填批號', inDate: cDate, sourceNote: cSrc, qty: cQty };
          const curSig = `${cCode}||${cLot}||${cQty}`;
          if (rEl._deductedTxId && curSig === rEl._origSig) itemObj.deductedTxId = rEl._deductedTxId;
          compList.push(itemObj);
        }
      }

      baseRows[rowIdx] = {
        ...baseRows[rowIdx],
        lotNo: selfLotInp.value.trim() || targetRow.lotNo,
        inDate: wrap.querySelector('#rc-self-date').value.trim() || '--',
        qty: E.roundQty(parseNumOrExpr(selfQtyInp.value, targetRow.qty)),
        sourceNote: wrap.querySelector('#rc-self-src').value.trim(),
        components: compList
      };

      const wantAutoDeduct = Boolean(wrap.querySelector('#rc-auto-deduct') && wrap.querySelector('#rc-auto-deduct').checked);
      const ts = serverNow(), logId = genId('LOGC'), qId = genId('QC');
      const logRec = { logId, action: 'SCHED_COMP_EDIT', refTxId: schedId, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: targetRow.itemCode, reason: `修正 ${targetRow.itemCode}(${baseRows[rowIdx].lotNo}) 零組件與進貨資料（共 ${compList.length} 件）`, serverTime: ts };
      try {
        await commitMultiPath({
          [`public_view/schedules/${schedId}/materialBreakdown`]: baseRows,
          [`public_view/schedules/${schedId}/manualOverride`]: true,
          [`public_view/schedules/${schedId}/snapshotSource`]: 'MANUAL_EDIT',
          [`private_console/audit_logs/${logId}`]: logRec,
          [`private_console/sync_queue/${qId}`]: logRec,
          'private_console/sync_flags/mirrorDirty': true
        });
        close();
        E.showToast('已儲存', 'success');
        if (wantAutoDeduct) {
          await handleDeductComponentsStock(schedId, rowIdx, true, baseRows);
        } else {
          openOrderDetailModal(schedId, `${schedId}__${rowIdx}`);
        }
      } catch (err) { E.showToast('儲存失敗：' + err.message, 'error'); }
    });

    scanAndEnhanceAllControls(wrap);
  }

  async function handleBackfillDeductClosedSchedule(schedId, needQty, reopenModal = true) {
    if (!S.auth.isAuthorized) return E.showToast('請先登入', 'error');
    const sc = S.schedules && S.schedules[schedId];
    if (!sc || needQty <= 0.0001) return false;

    const code = sc.itemCode;
    const plan = [];
    let rem = E.roundQty(needQty);
    const whMap = {};
    getAvailableLotsForItem(code, 'WH').forEach(l => { if (l.qty > 0.0001) whMap[l.lotNo] = l.qty; });

    const takeFromWh = (lotNo, maxTake) => {
      const avail = E.roundQty(whMap[lotNo] || 0);
      if (avail <= 0.0001 || rem <= 0.0001) return;
      const take = E.roundQty(Math.min(avail, rem, maxTake || rem));
      if (take <= 0.0001) return;
      whMap[lotNo] = E.roundQty(avail - take);
      rem = E.roundQty(rem - take);
      plan.push({ loc: 'WH', lotNo, qty: take });
    };

    const mb = Array.isArray(sc.materialBreakdown) ? sc.materialBreakdown : [];
    mb.filter(r => r && r.itemCode === code && r.lotNo).forEach(r => {
      takeFromWh(r.lotNo, Number(r.qty) || rem);
    });
    Object.keys(whMap).filter(l => !isWhExcelSyncedLot(code, l)).forEach(l => takeFromWh(l, rem));
    Object.keys(whMap).filter(l => isWhExcelSyncedLot(code, l)).forEach(l => takeFromWh(l, rem));

    if (plan.length === 0) {
      E.showToast(`${code} 庫房庫存為 0`, 'info');
      return false;
    }

    const linesTxt = plan.map(p => `• 🏬庫房｜批號 ${p.lotNo}：-${p.qty}`).join('\n');
    const ok = confirm(`補扣 ${getOrderNo(sc)} (${code})？\n\n${linesTxt}${rem > 0.0001 ? `\n\n（僅扣現有 ${E.roundQty(needQty - rem)}）` : ''}`);
    if (!ok) return false;

    const ts = serverNow();
    const updates = { 'private_console/sync_flags/mirrorDirty': true };
    plan.forEach((p, idx) => {
      const txId = `${genId('OUT')}${plan.length > 1 ? '-' + (idx + 1) : ''}`;
      const logId = genId('LOG');
      const qId = genId('Q');
      const tx = {
        txId, txType: 'OUTBOUND', location: p.loc, status: 'ACTIVE',
        txDate: (/^\d{4}-\d{2}-\d{2}$/.test(sc.dueDate || '') ? sc.dueDate : localTodayStr(0)),
        itemCode: code, goodQty: p.qty, scrapQty: 0, reworkQty: 0, lotNo: p.lotNo,
        schedId: sc.schedId, poNumber: getOrderNo(sc), poLine: sc.poLine || '',
        invoiceNo: sc.invoiceNo || '', consumedLots: [],
        source: 'MANUAL_BACKFILL_OUTBOUND', operatorAlias: S.auth.alias, createdAt: ts
      };
      const audit = {
        logId, action: 'TX_CREATE', refTxId: txId, operatorEmail: S.auth.email, operatorAlias: S.auth.alias,
        customerOrTarget: `PO:${getOrderNo(sc)}`, reason: `已結案訂單補扣庫存（批號:${p.lotNo}）`, serverTime: ts
      };
      updates[`public_view/transactions/${txId}`] = tx;
      updates[`private_console/audit_logs/${logId}`] = audit;
      updates[`private_console/sync_queue/${qId}`] = { ...audit, tx };
    });

    try {
      await commitMultiPath(updates);
      E.showToast(`已完成補扣：${code} -${E.roundQty(needQty - rem)}`, 'success');
      if (reopenModal) openOrderDetailModal(schedId);
      return true;
    } catch (err) {
      E.showToast('補扣失敗：' + err.message, 'error');
      return false;
    }
  }

  async function handleMarkScheduleDeductExempt(schedId, reopenModal = false) {
    if (!S.auth.isAuthorized) return E.showToast('請先登入', 'error');
    const sc = S.schedules && S.schedules[schedId];
    if (!sc) return false;
    if (!confirm(`將 ${getOrderNo(sc)} 設為免補扣？`)) return false;
    const ts = serverNow(), logId = genId('LOGEX'), qId = genId('QEX');
    const audit = {
      logId, action: 'SCHED_DEDUCT_EXEMPT', refTxId: schedId, operatorEmail: S.auth.email, operatorAlias: S.auth.alias,
      customerOrTarget: sc.itemCode, reason: '標記已結案訂單免補扣庫存', serverTime: ts
    };
    try {
      await commitMultiPath({
        [`public_view/schedules/${schedId}/deductExempt`]: true,
        [`public_view/schedules/${schedId}/updatedAt`]: ts,
        [`private_console/audit_logs/${logId}`]: audit,
        [`private_console/sync_queue/${qId}`]: audit,
        'private_console/sync_flags/mirrorDirty': true
      });
      E.showToast(`已設免補扣：${sc.itemCode}`, 'success');
      if (reopenModal) openOrderDetailModal(schedId);
      return true;
    } catch (err) {
      E.showToast('操作失敗：' + err.message, 'error');
      return false;
    }
  }

  async function handleDeductComponentsStock(schedId, rowIdx, reopenModal = true, overrideBreakdown = null) {
    if (!S.auth.isAuthorized) return E.showToast('請先登入', 'error');
    const sc = S.schedules && S.schedules[schedId];
    const srcMb = Array.isArray(overrideBreakdown) ? overrideBreakdown : (sc && sc.materialBreakdown);
    if (!sc || !Array.isArray(srcMb) || !srcMb[rowIdx]) {
      return E.showToast('查無零組件', 'error');
    }

    const baseRows = srcMb.map(r => {
      const copy = { ...r };
      if (Array.isArray(r.components)) copy.components = r.components.map(c => ({ ...c }));
      else delete copy.components;
      return copy;
    });
    const targetRow = baseRows[rowIdx];
    const comps = Array.isArray(targetRow.components) ? targetRow.components : [];
    const pendingIdx = [];
    comps.forEach((c, i) => {
      if (c && c.itemCode && Number(c.qty) > 0.0001 && !isComponentDeductedActive(c)) pendingIdx.push(i);
    });

    if (pendingIdx.length === 0) {
      E.showToast('皆已扣帳', 'info');
      return false;
    }

    const plan = [];
    const transfersNeeded = [];
    pendingIdx.forEach(i => {
      const c = comps[i];
      const code = String(c.itemCode).trim();
      const lot = String(c.lotNo || '目前無批號').trim() || '目前無批號';
      const qty = E.roundQty(Number(c.qty) || 0);
      const flAvail = E.roundQty((S.computed.lots && S.computed.lots[`${code}||${lot}`]) || 0);
      const whAvail = E.roundQty((S.computed.whLots && S.computed.whLots[`${code}||${lot}`]) || 0);

      let fromWh = 0;
      if (flAvail < qty - 0.0001 && whAvail > 0.0001) {
        fromWh = E.roundQty(Math.min(whAvail, qty - Math.max(0, flAvail)));
      }
      const afterFl = E.roundQty(flAvail + fromWh - qty);
      const afterWh = E.roundQty(whAvail - fromWh);
      plan.push({ idx: i, code, lot, qty, flAvail, whAvail, fromWh, afterFl, afterWh });
      if (fromWh > 0.0001) transfersNeeded.push({ code, lot, qty: fromWh });
    });

    const summaryLines = plan.map(p => {
      const locInfo = p.fromWh > 0
        ? `庫房 ${p.whAvail}➔${p.afterWh}、現場 ${p.flAvail}➔${p.afterFl}`
        : `現場 ${p.flAvail}➔${p.afterFl}`;
      const negWarn = p.afterFl < -0.0001 ? ' ⚠️將變負數' : '';
      return `• ${p.code}（批號 ${p.lot}）：-${p.qty}（${locInfo}${negWarn}）`;
    }).join('\n');

    const ok = confirm(
      `扣除 ${plan.length} 件零組件庫存？\n${summaryLines}\n\n（不增成品，可於流水帳作廢）`
    );
    if (!ok) return false;

    const ts = serverNow();
    const txDate = (/^\d{4}-\d{2}-\d{2}$/.test(targetRow.inDate || '') ? targetRow.inDate : localTodayStr(0));
    const wkId = genId('WKC');
    const updates = { 'private_console/sync_flags/mirrorDirty': true };

    transfersNeeded.forEach((tr, tIdx) => {
      const trId = `${genId('TR')}-${tIdx + 1}`;
      const logTrId = genId('LOG');
      const qTrId = genId('Q');
      const trTx = {
        txId: trId, txType: 'TRANSFER', transferDir: 'WH_TO_FLOOR', location: 'FLOOR',
        status: 'ACTIVE', txDate, itemCode: tr.code, goodQty: tr.qty, scrapQty: 0, reworkQty: 0,
        lotNo: tr.lot, consumedLots: [], schedId: sc.schedId, poNumber: getOrderNo(sc),
        source: 'COMP_BACKFILL_TRANSFER', operatorAlias: S.auth.alias, createdAt: ts
      };
      const trAudit = {
        logId: logTrId, action: 'TX_CREATE', refTxId: trId, operatorEmail: S.auth.email, operatorAlias: S.auth.alias,
        customerOrTarget: '庫房➔現場', reason: `補扣 ${targetRow.itemCode} 零組件自動調撥`, serverTime: ts
      };
      updates[`public_view/transactions/${trId}`] = trTx;
      updates[`private_console/audit_logs/${logTrId}`] = trAudit;
      updates[`private_console/sync_queue/${qTrId}`] = { ...trAudit, tx: trTx };
    });

    const wkTx = {
      txId: wkId, txType: 'WORKLOG', location: 'FLOOR', status: 'ACTIVE',
      txDate, itemCode: targetRow.itemCode, stepSeq: 1, stepName: '補扣零組件用料',
      isFinalStep: false, goodQty: 0, scrapQty: 0, reworkQty: 0,
      lotNo: targetRow.lotNo || '目前無批號',
      consumedLots: plan.map(p => ({ itemCode: p.code, lotNo: p.lot, qty: p.qty })),
      schedId: sc.schedId, poNumber: getOrderNo(sc), poLine: sc.poLine || '',
      invoiceNo: sc.invoiceNo || '', source: 'COMP_BACKFILL_WORKLOG',
      operatorAlias: S.auth.alias, createdAt: ts
    };
    const wkLogId = genId('LOG');
    const wkQId = genId('Q');
    const wkAudit = {
      logId: wkLogId, action: 'TX_CREATE', refTxId: wkId, operatorEmail: S.auth.email, operatorAlias: S.auth.alias,
      customerOrTarget: `${targetRow.itemCode}(${targetRow.lotNo})`,
      reason: `補扣 ${targetRow.itemCode} 零組件庫存（共 ${plan.length} 件）`, serverTime: ts
    };

    plan.forEach(p => { baseRows[rowIdx].components[p.idx].deductedTxId = wkId; });

    updates[`public_view/transactions/${wkId}`] = wkTx;
    updates[`public_view/schedules/${schedId}/materialBreakdown`] = baseRows;
    updates[`private_console/audit_logs/${wkLogId}`] = wkAudit;
    updates[`private_console/sync_queue/${wkQId}`] = { ...wkAudit, tx: wkTx };

    try {
      await commitMultiPath(updates);
      E.showToast(`已扣 ${plan.length} 件零組件`, 'success');
      if (reopenModal) openOrderDetailModal(schedId, `${schedId}__${rowIdx}`);
      return true;
    } catch (err) {
      E.showToast('零組件扣帳失敗：' + err.message, 'error');
      return false;
    }
  }

  /* ==================== 5. 批號追溯（V10 乾淨外框分型號版：來源 / 去向） ==================== */
  let isMutatingTrace = false;

  function resolveOutboundInvoiceByTxId(txId) {
    const id = String(txId || '').trim();
    if (!id) return '';
    const tx = S.transactions && S.transactions[id];
    if (!tx) return '';
    let inv = String(tx.invoiceNo || '').trim();
    if ((!inv || inv.toUpperCase() === 'TBD') && tx.schedId && S.schedules && S.schedules[tx.schedId]) {
      inv = String(S.schedules[tx.schedId].invoiceNo || '').trim();
    }
    return (inv && inv.toUpperCase() !== 'TBD') ? inv : '';
  }

  function sanitizeTracePanelHeader() {
    const panel = document.getElementById('panel-trace');
    if (!panel || panel.dataset.wmsTraceHeadV10 === '1') return;
    panel.dataset.wmsTraceHeadV10 = '1';
    panel.querySelectorAll('h2, h3, p, .muted, .panel-header *').forEach(el => {
      if (el.closest('#trace-output')) return;
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, null);
      let n;
      while ((n = walker.nextNode())) {
        if (!n.nodeValue) continue;
        const next = n.nodeValue
          .replace(/流向半成品、併批成品與出貨攔截/g, '來源與去向查詢')
          .replace(/出貨攔截/g, '出貨紀錄')
          .replace(/流出警報/g, '出貨紀錄')
          .replace(/反向追溯\s*[（(][^）)]*[）)]/g, '來源')
          .replace(/正向追蹤\s*[（(][^）)]*[）)]/g, '去向')
          .replace(/餘量/g, '');
        if (next !== n.nodeValue) n.nodeValue = next;
      }
    });
  }

  function isInvalidTraceLot(lot) {
    const s = String(lot || '').trim();
    return !s || s === '--' || s === '無批號' || s === '目前無批號' || s === '缺料' || s === '待補進貨批號';
  }

  function findTraceMatchesForKeyword(lotKw) {
    ensureIndexes();
    const kw = String(lotKw || '').trim();
    if (!kw) return [];
    const kwLow = kw.toLowerCase();

    const allPairs = new Map(); // "code||lotLow" -> { itemCode, lotNo, invoices: Set }
    const registerPair = (itemCode, lotNo, inv = '') => {
      const code = String(itemCode || '').trim();
      const lot = String(lotNo || '').trim();
      if (!code || isInvalidTraceLot(lot)) return;
      const key = `${code}||${lot.toLowerCase()}`;
      let rec = allPairs.get(key);
      if (!rec) {
        rec = { itemCode: code, lotNo: lot, invoices: new Set() };
        allPairs.set(key, rec);
      }
      const cleanInv = String(inv || '').trim();
      if (cleanInv && cleanInv.toUpperCase() !== 'TBD') rec.invoices.add(cleanInv.toLowerCase());
    };

    Object.values(S.transactions || {}).forEach(tx => {
      if (!tx || tx.status !== 'ACTIVE' || tx.txType === 'REVERSAL') return;
      const inv = resolveOutboundInvoiceByTxId(tx.txId) || tx.invoiceNo || '';
      registerPair(tx.itemCode, tx.lotNo, inv);
      if (tx.txType === 'WORKLOG') {
        const cLots = Array.isArray(tx.consumedLots) ? tx.consumedLots : Object.values(tx.consumedLots || {});
        cLots.forEach(cl => { if (cl) registerPair(cl.itemCode, cl.lotNo); });
      }
    });

    Idx.whLotsByItem.forEach((arr, code) => arr.forEach(x => registerPair(code, x.lotNo)));
    Idx.flLotsByItem.forEach((arr, code) => arr.forEach(x => registerPair(code, x.lotNo)));

    const exact = [];
    const partial = [];
    allPairs.forEach(rec => {
      const lotLow = rec.lotNo.toLowerCase();
      const dispInv = resolveLotDisplayInvoice(rec.itemCode, rec.lotNo).toLowerCase();
      const isExact = lotLow === kwLow || rec.invoices.has(kwLow) || (dispInv && dispInv.split(/\s*\/\s*/).includes(kwLow));
      if (isExact) {
        exact.push(rec);
      } else if (lotLow.includes(kwLow) || (dispInv && dispInv.includes(kwLow)) || Array.from(rec.invoices).some(iv => iv.includes(kwLow))) {
        partial.push(rec);
      }
    });

    return exact.length > 0 ? exact : partial;
  }

  function buildForwardNodeData(itemCode, lotNo, rootLotLow, depth = 0, visited = new Set()) {
    const keyLow = `${itemCode}||${String(lotNo || '').trim().toLowerCase()}`;
    if (depth > 6 || visited.has(keyLow)) {
      return { directOutbounds: [], scraps: [], children: [], shippedTxMap: new Map(), directOutQty: 0, consumedOutQty: 0, scrapOutQty: 0, totalUsed: 0 };
    }
    const nextVisited = new Set(visited);
    nextVisited.add(keyLow);

    const txs = Idx.txByItemLot.get(keyLow) || [];
    const directOutbounds = [];
    const scraps = [];
    const shippedTxMap = new Map();
    let directOutQty = 0;
    let scrapOutQty = 0;

    txs.forEach(tx => {
      if (tx.txType === 'OUTBOUND') {
        const qty = E.roundQty(Number(tx.goodQty) || 0);
        if (qty <= 0.0001) return;
        const inv = resolveOutboundInvoiceByTxId(tx.txId);
        const po = tx.poNumber || (tx.schedId && S.schedules && S.schedules[tx.schedId] ? getOrderNo(S.schedules[tx.schedId]) : '');
        directOutbounds.push({
          txId: tx.txId,
          date: tx.txDate || '--',
          qty,
          invoiceNo: inv,
          poNumber: po,
          schedId: tx.schedId || ''
        });
        shippedTxMap.set(tx.txId, qty);
        directOutQty = E.roundQty(directOutQty + qty);
      } else if (tx.txType === 'ADJUST' && (tx.subType === 'SCRAP' || Number(tx.scrapQty) > 0)) {
        const sq = E.roundQty(Number(tx.scrapQty) || Math.abs(Number(tx.goodQty) || 0));
        if (sq > 0.0001) {
          scraps.push({ date: tx.txDate || '--', qty: sq, reason: tx.scrapReason || '' });
          scrapOutQty = E.roundQty(scrapOutQty + sq);
        }
      }
    });
    directOutbounds.sort((a, b) => String(a.date).localeCompare(String(b.date)));

    const consumedRefs = Idx.consumedByItemLot.get(keyLow) || [];
    const childGroupMap = new Map(); // "childCode||childLotLow" -> { itemCode, lotNo, earliestDate, usedQty }
    let consumedOutQty = 0;
    consumedRefs.forEach(({ tx, qty }) => {
      if (!tx || !tx.itemCode) return;
      const cCode = String(tx.itemCode).trim();
      const cLot = String(tx.lotNo || '--').trim();
      const ck = `${cCode}||${cLot.toLowerCase()}`;
      const uq = E.roundQty(Number(qty) || 0);
      consumedOutQty = E.roundQty(consumedOutQty + uq);
      if (!childGroupMap.has(ck)) {
        childGroupMap.set(ck, { itemCode: cCode, lotNo: cLot, earliestDate: tx.txDate || '9999-99-99', usedQty: uq });
      } else {
        const g = childGroupMap.get(ck);
        g.usedQty = E.roundQty(g.usedQty + uq);
        if (tx.txDate && tx.txDate < g.earliestDate) g.earliestDate = tx.txDate;
      }
    });

    const children = [];
    childGroupMap.forEach(ch => {
      const sub = buildForwardNodeData(ch.itemCode, ch.lotNo, rootLotLow, depth + 1, nextVisited);
      sub.shippedTxMap.forEach((q, id) => shippedTxMap.set(id, q));

      const resolvedInv = resolveLotDisplayInvoice(ch.itemCode, ch.lotNo);
      let displayLot = ch.lotNo;
      if (resolvedInv && (/^WK-/i.test(ch.lotNo) || ch.lotNo.toLowerCase() === rootLotLow)) {
        displayLot = resolvedInv;
      }

      children.push({
        itemCode: ch.itemCode,
        rawLotNo: ch.lotNo,
        displayLot,
        earliestDate: ch.earliestDate,
        usedQty: ch.usedQty,
        sub
      });
    });

    children.sort((a, b) => String(a.earliestDate).localeCompare(String(b.earliestDate)) || String(a.itemCode).localeCompare(String(b.itemCode)));
    const totalUsed = E.roundQty(directOutQty + consumedOutQty + scrapOutQty);
    return { directOutbounds, scraps, children, shippedTxMap, directOutQty, consumedOutQty, scrapOutQty, totalUsed };
  }

  function renderSourceColumnHtml(itemCode, lotNo) {
    const keyLow = `${itemCode}||${String(lotNo || '').trim().toLowerCase()}`;
    const txs = Idx.txByItemLot.get(keyLow) || [];
    const inbounds = [];
    const worklogs = [];

    txs.forEach(tx => {
      const q = E.roundQty(Number(tx.goodQty) || 0);
      if (tx.txType === 'INBOUND' || (tx.txType === 'ADJUST' && q > 0 && tx.subType !== 'SCRAP')) {
        if (q > 0.0001) inbounds.push({ date: tx.txDate || '--', qty: q, lotNo: String(tx.lotNo || lotNo || '--').trim() });
      } else if (tx.txType === 'WORKLOG') {
        const cLots = Array.isArray(tx.consumedLots) ? tx.consumedLots : Object.values(tx.consumedLots || {});
        const validComps = cLots
          .filter(c => c && c.itemCode && Number(c.qty) > 0.0001)
          .map(c => ({ itemCode: String(c.itemCode).trim(), lotNo: String(c.lotNo || '--').trim(), qty: E.roundQty(Number(c.qty) || 0) }));
        if (q > 0.0001 || validComps.length > 0) {
          worklogs.push({ date: tx.txDate || '--', goodQty: q, comps: validComps });
        }
      }
    });

    inbounds.sort((a, b) => String(a.date).localeCompare(String(b.date)));
    worklogs.sort((a, b) => String(a.date).localeCompare(String(b.date)));

    const blocks = [];
    inbounds.forEach(ib => {
      const ibLotHtml = !isInvalidTraceLot(ib.lotNo)
        ? `<span class="wms-trace-lot-pill">批號 ${E.escapeHtml(ib.lotNo)}</span>`
        : '';
      blocks.push(`
        <div class="wms-trace-src-row">
          <div class="wms-trace-src-left">
            <span class="wms-trace-date">${E.escapeHtml(ib.date)}</span>
            ${ibLotHtml}
          </div>
          <span class="wms-trace-src-qty">進貨 <strong>${ib.qty}</strong></span>
        </div>`);
    });

    worklogs.forEach(wk => {
      const compHtml = wk.comps.length > 0 ? `
        <div class="wms-trace-src-comps">
          ${wk.comps.map(c => {
            const inInfo = findInboundInfoForLot(c.itemCode, c.lotNo);
            const inDateTag = (inInfo && inInfo.inDate && inInfo.inDate !== '--') ? `<span class="muted">(${E.escapeHtml(inInfo.inDate)})</span>` : '';
            const lotBadgeHtml = !isInvalidTraceLot(c.lotNo)
              ? `<button type="button" class="wms-trace-comp-lot-btn" data-tr-jump-lot="${E.escapeHtml(c.lotNo)}" title="點擊追溯此進貨批號">批號 ${E.escapeHtml(c.lotNo)}</button>`
              : `<span class="wms-trace-lot-pill">無批號</span>`;
            return `<div class="wms-trace-src-comp-row"><span>└ <strong>${E.escapeHtml(c.itemCode)}</strong></span>${lotBadgeHtml}<span>× ${c.qty}</span>${inDateTag}</div>`;
          }).join('')}
        </div>` : '';

      blocks.push(`
        <div class="wms-trace-src-row" style="flex-direction:column; align-items:stretch; gap:0;">
          <div style="display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap;">
            <span class="wms-trace-date">${E.escapeHtml(wk.date)}</span>
            <span class="wms-trace-src-qty">${wk.goodQty > 0 ? `生產 <strong>${wk.goodQty}</strong>` : '用料紀錄'}</span>
          </div>
          ${compHtml}
        </div>`);
    });

    if (blocks.length === 0) {
      if (lotNo === 'INIT' || lotNo === 'WH-INIT' || lotNo === 'WH-前期餘額') {
        return `<div class="wms-trace-src-row"><span>期初庫存</span><span class="wms-trace-lot-pill">批號 ${E.escapeHtml(lotNo)}</span></div>`;
      }
      return `<div class="wms-trace-empty">無來源紀錄</div>`;
    }
    return `<div class="wms-trace-src-list">${blocks.join('')}</div>`;
  }

  function renderForwardNodeHtml(nodeData, isNested = false) {
    const blocks = [];

    nodeData.directOutbounds.forEach(ob => {
      const destLabel = ob.invoiceNo || ob.poNumber || '';
      const hasSched = Boolean(ob.schedId && S.schedules && S.schedules[ob.schedId]);
      const destHtml = destLabel
        ? (hasSched
            ? `<button type="button" class="wms-trace-ship-inv-btn" data-tr-open-sc="${E.escapeHtml(ob.schedId)}" title="查看訂單詳情">${E.escapeHtml(destLabel)}</button>`
            : `<span class="wms-trace-lot-pill">${E.escapeHtml(destLabel)}</span>`)
        : '';
      blocks.push(`
        <div class="wms-trace-ship-row ${isNested ? '' : 'is-root'}">
          <div class="wms-trace-ship-meta">
            <span>訂單出貨數 <strong>${ob.qty}</strong></span>
            <span class="wms-trace-dot">·</span>
            <span class="wms-trace-date">${E.escapeHtml(ob.date)}</span>
          </div>
          ${destHtml}
        </div>`);
    });

    nodeData.children.forEach(ch => {
      const subHtml = renderForwardNodeHtml(ch.sub, true);
      const hasDirectOut = ch.sub.directOutbounds.length > 0;
      const hasNestedChild = ch.sub.children.length > 0;
      const hasScraps = ch.sub.scraps.length > 0;
      const hasAnySub = hasDirectOut || hasNestedChild || hasScraps;

      // 若下層出貨單號與批號完全相同，避免上下重複顯示同一組號碼
      const dispLotLow = String(ch.displayLot || '').trim().toLowerCase();
      const allOutMatchLot = hasDirectOut && !hasNestedChild && ch.sub.directOutbounds.every(ob => {
        const lbl = String(ob.invoiceNo || ob.poNumber || '').trim().toLowerCase();
        return lbl && lbl === dispLotLow;
      });
      const lotHtml = (!isInvalidTraceLot(ch.displayLot) && !allOutMatchLot)
        ? `<span class="wms-trace-lot-pill">批號 ${E.escapeHtml(ch.displayLot)}</span>`
        : '';

      const bodyContent = hasAnySub
        ? (hasNestedChild ? `<div class="wms-trace-nested">${subHtml}</div>` : subHtml)
        : `<div class="wms-trace-empty" style="padding:2px 0; font-size:0.82rem;">尚未出貨</div>`;

      blocks.push(`
        <div class="wms-trace-branch">
          <div class="wms-trace-branch-head">
            <div class="wms-trace-child-head">
              <strong>${E.escapeHtml(ch.itemCode)}</strong>
              ${lotHtml}
            </div>
            ${ch.usedQty > 0 ? `<span class="wms-trace-used-pill">使用 ${ch.usedQty}</span>` : ''}
          </div>
          <div class="wms-trace-branch-body">
            ${bodyContent}
          </div>
        </div>`);
    });

    nodeData.scraps.forEach(sc => {
      blocks.push(`
        <div class="wms-trace-scrap-row">
          <span>報廢 <strong>${sc.qty}</strong></span>
          <span class="wms-trace-dot">·</span>
          <span>${E.escapeHtml(sc.date)}</span>
          ${sc.reason ? `<span class="wms-trace-dot">·</span><span>${E.escapeHtml(sc.reason)}</span>` : ''}
        </div>`);
    });

    return blocks.join('');
  }

  function enhanceTracePanelWithOrderHistory(force = false) {
    const outEl = document.getElementById('trace-output');
    const inpEl = document.getElementById('trace-lot-input');
    if (!outEl || !inpEl || isMutatingTrace) return;

    const alreadyRendered = Boolean(outEl.querySelector('.wms-trace-root'));
    const lotKw = inpEl.value.trim();
    const sig = `${lotKw.toLowerCase()}@${Idx.version}`;
    if (!force && alreadyRendered && outEl.dataset.wmsTraceSig === sig) return;

    isMutatingTrace = true;
    if (CState.traceObserver) CState.traceObserver.disconnect();
    try {
      updateTraceBackBtn();
      sanitizeTracePanelHeader();

      if (!lotKw) {
        outEl.dataset.wmsTraceSig = sig;
        return;
      }

      const matches = findTraceMatchesForKeyword(lotKw);
      const lotLow = lotKw.toLowerCase();
      const allocMap = computeGlobalOrderMaterialAllocations(false);
      const hits = [];

      Object.values(S.schedules || {}).forEach(sc => {
        if (!sc) return;
        const info = getScheduleLightInfo(sc, allocMap);
        const isClosed = info.light === 'CLOSED';
        const pack = getOrderMaterialPack(sc, allocMap);
        (pack.rows || []).forEach(r => {
          if (!r) return;
          if (String(r.lotNo || '').trim().toLowerCase() === lotLow) {
            const hasOut = getOutboundQtyForSched(sc.schedId) > 0.0001;
            hits.push({
              sc, isClosed, mode: 'DIRECT',
              usedItem: r.itemCode, parentItem: sc.itemCode, parentLot: r.lotNo,
              qty: E.roundQty(Number(r.qty) || 0), deducted: hasOut
            });
          }
          (Array.isArray(r.components) ? r.components : []).forEach(c => {
            if (!c || String(c.lotNo || '').trim().toLowerCase() !== lotLow) return;
            hits.push({
              sc, isClosed, mode: 'COMPONENT',
              usedItem: c.itemCode, parentItem: r.itemCode, parentLot: r.lotNo || '--',
              qty: E.roundQty(Number(c.qty) || 0), deducted: isComponentDeductedActive(c)
            });
          });
        });
      });

      if (matches.length === 0 && hits.length === 0) {
        outEl.innerHTML = `<div class="wms-trace-root"><div class="empty-state">查無批號「${E.escapeHtml(lotKw)}」</div></div>`;
        outEl.dataset.wmsTraceSig = sig;
        return;
      }

      const enriched = matches.map(m => {
        const keyExact = `${m.itemCode}||${m.lotNo}`;
        const whQty = E.roundQty((S.computed.whLots && S.computed.whLots[keyExact]) || 0);
        const flQty = E.roundQty((S.computed.lots && S.computed.lots[keyExact]) || 0);
        const fwd = buildForwardNodeData(m.itemCode, m.lotNo, m.lotNo.toLowerCase(), 0, new Set());
        const totalUsed = E.roundQty(fwd.totalUsed || 0);
        const hasActivity = totalUsed > 0 || fwd.children.length > 0 || fwd.scraps.length > 0 || fwd.directOutbounds.length > 0;
        return { ...m, whQty, flQty, fwd, totalUsed, hasActivity };
      });

      enriched.sort((a, b) => {
        if (a.hasActivity !== b.hasActivity) return a.hasActivity ? -1 : 1;
        if (a.totalUsed !== b.totalUsed) return b.totalUsed - a.totalUsed;
        return String(a.itemCode).localeCompare(String(b.itemCode));
      });

      const cardsHtml = enriched.map(item => {
        const srcHtml = renderSourceColumnHtml(item.itemCode, item.lotNo);
        const dstInner = renderForwardNodeHtml(item.fwd);
        const dstHtml = dstInner
          ? `<div class="wms-trace-dst-list">${dstInner}</div>`
          : `<div class="wms-trace-empty">無去向</div>`;

        return `
          <div class="wms-trace-item-card">
            <div class="wms-trace-item-head">
              <div class="wms-trace-item-model">${E.escapeHtml(item.itemCode)}</div>
              <div class="wms-trace-stock-group">
                <span class="wms-trace-stock-pill ${item.whQty > 0 ? 'has-qty' : ''}">🏬 庫房 <strong>${item.whQty}</strong></span>
                <span class="wms-trace-stock-pill ${item.flQty > 0 ? 'has-qty' : ''}">🏭 現場 <strong>${item.flQty}</strong></span>
              </div>
            </div>
            <div class="wms-trace-cols">
              <div class="wms-trace-col col-src">
                <div class="wms-trace-col-head"><span>⬆️ 來源</span></div>
                ${srcHtml}
              </div>
              <div class="wms-trace-col col-dst">
                <div class="wms-trace-col-head">
                  <span>⬇️ 去向</span>
                  ${item.totalUsed > 0 ? `<span class="wms-trace-ship-total">已使用 ${item.totalUsed}</span>` : ''}
                </div>
                ${dstHtml}
              </div>
            </div>
          </div>`;
      }).join('');

      const ordersCardHtml = hits.length > 0 ? `
        <details class="wms-trace-order-card">
          <summary class="wms-trace-order-head"><span>📦 關聯訂單（${hits.length}）</span></summary>
          <div class="wms-trace-order-body">
            <div class="table-wrap">
              <table class="data-table" style="font-size:0.84rem;">
                <thead>
                  <tr><th>狀態</th><th>出貨日</th><th>PO / INV</th><th>用途</th><th class="num">用量</th><th>扣帳</th><th style="text-align:center;">詳情</th></tr>
                </thead>
                <tbody>
                  ${hits.map(h => {
                    const lineTag = h.sc.poLine ? `#${h.sc.poLine}` : '';
                    const flowTxt = h.mode === 'COMPONENT'
                      ? `<strong>${E.escapeHtml(h.usedItem)}</strong> ➔ <strong>${E.escapeHtml(h.parentItem)}</strong> (<code>${E.escapeHtml(h.parentLot)}</code>)`
                      : `出貨 <strong>${E.escapeHtml(h.usedItem)}</strong>`;
                    return `
                      <tr>
                        <td>${h.isClosed ? '<span class="badge badge-blue">✅ 已出貨</span>' : '<span class="badge badge-raw">📌 待出貨</span>'}</td>
                        <td><strong>${E.escapeHtml(h.sc.dueDate || '待排期')}</strong></td>
                        <td><strong>${E.escapeHtml(getOrderNo(h.sc) + lineTag)}</strong>${h.sc.invoiceNo ? ` <span class="badge badge-blue">${E.escapeHtml(h.sc.invoiceNo)}</span>` : ''}</td>
                        <td>${flowTxt}</td>
                        <td class="num"><strong>${h.qty}</strong></td>
                        <td>${h.deducted ? '<span class="badge badge-green">已扣</span>' : '<span class="badge badge-raw">未扣</span>'}</td>
                        <td style="text-align:center;"><button type="button" class="btn btn-outline btn-sm btn-icon-sq" data-tr-open-sc="${E.escapeHtml(h.sc.schedId)}" title="查看詳情">🔍</button></td>
                      </tr>`;
                  }).join('')}
                </tbody>
              </table>
            </div>
          </div>
        </details>` : '';

      outEl.innerHTML = `<div class="wms-trace-root">${cardsHtml}${ordersCardHtml}</div>`;
      outEl.dataset.wmsTraceSig = sig;

      outEl.querySelectorAll('[data-tr-open-sc]').forEach(btn => {
        btn.addEventListener('click', () => {
          pushRelJump({ type: 'TRACE', lotKw: inpEl.value.trim() });
          openOrderDetailModal(btn.dataset.trOpenSc);
        });
      });
      outEl.querySelectorAll('[data-tr-jump-lot]').forEach(btn => {
        btn.addEventListener('click', () => {
          const nextLot = btn.dataset.trJumpLot;
          if (!nextLot || nextLot === inpEl.value.trim()) return;
          pushRelJump({ type: 'TRACE_LOT', lotKw: inpEl.value.trim() });
          inpEl.value = nextLot;
          const runBtn = document.getElementById('btn-run-trace');
          if (runBtn) runBtn.click();
          else enhanceTracePanelWithOrderHistory(true);
        });
      });
    } finally {
      isMutatingTrace = false;
      if (CState.traceObserver && outEl) CState.traceObserver.observe(outEl, { childList: true });
    }
  }

  function startTraceObserver() {
    const outEl = document.getElementById('trace-output');
    if (!outEl || CState.traceObserver) return;
    CState.traceObserver = new MutationObserver(() => {
      if (!isMutatingTrace) enhanceTracePanelWithOrderHistory(false);
    });
    CState.traceObserver.observe(outEl, { childList: true });
  }

  /* ==================== 6. 訂單詳情彈窗 ==================== */
  function cleanCustomOrderNote(noteStr) {
    if (!noteStr) return '';
    return String(noteStr)
      .split(/\s*\|\s*/)
      .map(s => s.trim())
      .filter(s => s && !/^(INV:|接單:|訂單總數:)/i.test(s) && !/\.xlsx?m?$/i.test(s))
      .join(' | ');
  }

  function openOrderDetailModal(schedId, autoExpandKey = '') {
    const targetSc = S.schedules && S.schedules[schedId];
    if (!targetSc) return E.showToast('查無訂單', 'error');

    const allocMap = computeGlobalOrderMaterialAllocations(false);
    const orderNo = getOrderNo(targetSc);
    const sameOrderLines = Object.values(S.schedules || {})
      .filter(s => s && getOrderNo(s) === orderNo)
      .sort((a, b) => (Number(a.lineNo || a.poLine || 99) - Number(b.lineNo || b.poLine || 99)) || String(a.dueDate || '').localeCompare(String(b.dueDate || '')));

    const isAdmin = S.auth.isAuthorized && S.auth.role === 'admin';
    const isSingleLine = sameOrderLines.length === 1;
    const headerLineSuffix = isSingleLine && targetSc.poLine ? `#${targetSc.poLine}` : '';
    const poTotalNum = E.roundQty(
      Number(targetSc.poQty) || sameOrderLines.reduce((acc, s) => acc + (Number(s.qty) || 0), 0)
    );
    const customNote = cleanCustomOrderNote(targetSc.note);

    const lightBadgeMap = {
      GREEN: `<span class="badge badge-green">🟢 足夠</span>`,
      YELLOW: `<span class="badge badge-yellow">🟡 趕工</span>`,
      RED: `<span class="badge badge-red">🔴 缺料</span>`,
      ISSUE: `<span class="badge badge-red">⚠️ 異常</span>`,
      CLOSED: `<span class="badge badge-blue">✅ 已出貨</span>`
    };

    const linesHtml = sameOrderLines.map((sc, idx) => {
      const info = getScheduleLightInfo(sc, allocMap);
      const pack = getOrderMaterialPack(sc, allocMap);
      const it = S.items && S.items[sc.itemCode];
      const wh = E.roundQty((S.computed.whStock && S.computed.whStock[sc.itemCode]) || 0);
      const qty = E.roundQty(Number(sc.qty) || 0);
      const linkedOutQty = getOutboundQtyForSched(sc.schedId);
      const unDeductedQty = E.roundQty(Math.max(0, qty - linkedOutQty));
      const showBackfillBtn = S.auth.isAuthorized && info.light === 'CLOSED' && !sc.deductExempt && unDeductedQty > 0.0001 && wh > 0.0001 && sc.source !== 'HIST_MANUAL' && sc.closeType !== 'OPOR_CANCELLED';
      const rows = pack.rows || [];
      let explainTxt = '';
      if (info.light === 'CLOSED' && pack.isClosedNoSnap) {
        explainTxt = '';
      } else if (info.light !== 'CLOSED' && !sc.manualOverride && pack.fgUsed > 0 && pack.needProduce > 0) {
        explainTxt = `現貨 <strong>${pack.fgUsed}</strong> ｜ 需做 <strong>${pack.needProduce}</strong>`;
      }

      const matRowsHtml = rows.length === 0
        ? `<tr><td colspan="4" class="muted" style="text-align:center;">無用料明細</td></tr>`
        : rows.map((r, rIdx) => {
            const isFg = r.role === 'FG_STOCK';
            const isShort = r.role === 'SHORTAGE' || r.lotNo === '待補進貨批號' || r.lotNo === '缺料';
            const trCls = isFg ? 'row-fg' : (isShort ? 'row-shortage' : '');
            const expKey = `${sc.schedId}__${rIdx}`;
            const isOpen = autoExpandKey === expKey;
            const compRes = resolveComponentsForBreakdownRow(r);
            const hasCompCount = compRes.items.length;
            const undeductedComps = (compRes.mode === 'MANUAL' && Array.isArray(r.components))
              ? r.components.filter(c => c && c.itemCode && Number(c.qty) > 0.0001 && !isComponentDeductedActive(c))
              : [];
            const allCompsDeducted = compRes.mode === 'MANUAL' && Array.isArray(r.components) && r.components.length > 0 && undeductedComps.length === 0;

            const tag = isShort ? `<span class="badge badge-red" style="margin-left:4px;">缺料</span>`
              : (r.role === 'SEMI_STOCK' ? `<span class="badge badge-blue" style="margin-left:4px;">半成品</span>` : '');
            const compHintBadge = hasCompCount > 0
              ? `<span class="badge badge-blue" style="margin-left:4px;">🔩 ${hasCompCount}</span>`
              : '';

            const selfSrcLine = r.sourceNote
              ? `<strong>來源：</strong>${E.escapeHtml(stripAdminText(formatCleanSourceText(r.sourceNote)))}`
              : (compRes.selfInbound
                ? `<span title="${E.escapeHtml(compRes.selfInbound.txIds.join(', '))}"><strong>來源：</strong>${E.escapeHtml(stripAdminText(formatCleanSourceText(`${compRes.selfInbound.typeLabel}｜${compRes.selfInbound.inDate}｜${compRes.selfInbound.sourceText}`)))}</span>`
                : '');

            const isPlaceholderLot = !r.lotNo || r.lotNo === '--' || r.lotNo === '無批號' || r.lotNo === '目前無批號';
            const lotCellHtml = isShort
              ? `<span style="color:#b91c1c; font-weight:700;">缺料</span>`
              : (!isPlaceholderLot
                ? `<button type="button" class="lot-jump-btn" data-jump-lot="${E.escapeHtml(r.lotNo)}" data-jump-exp="${E.escapeHtml(expKey)}" title="點擊查看批號詳情">🔍 ${E.escapeHtml(r.lotNo)}</button>`
                : `<span>${E.escapeHtml(r.lotNo || '--')}</span>`);

            const compSubHtml = compRes.items.length === 0
              ? `<div class="muted" style="font-size:0.8rem;">無零組件</div>`
              : `
                <table class="comp-sub-table">
                  <thead>
                    <tr>
                      <th>零組件</th>
                      <th>批號</th>
                      <th>日期</th>
                      <th>來源</th>
                      <th class="num">用量</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${compRes.items.map(ci => {
                      const cleanSrc = stripAdminText(formatCleanSourceText(ci.sourceText));
                      const txTip = ci.txIds && ci.txIds.length ? `單號：${ci.txIds.join(', ')}` : '';
                      const showPerRowDeduct = !allCompsDeducted && compRes.mode === 'MANUAL';
                      const rowDeductBadge = showPerRowDeduct
                        ? (ci.deductedTxId
                            ? `<div><span class="badge badge-green" style="font-size:0.68rem;">已扣</span></div>`
                            : `<div><span class="badge badge-yellow" style="font-size:0.68rem;">未扣</span></div>`)
                        : '';
                      const canJump = ci.lotNo && ci.lotNo !== '--' && ci.lotNo !== '待補填實際批號' && ci.lotNo !== '目前無批號' && ci.lotNo !== '無批號' && ci.lotNo !== '缺料';
                      return `
                      <tr>
                        <td><strong>${E.escapeHtml(ci.itemCode)}</strong>${formatItemSpecHtml(S.items && S.items[ci.itemCode])}${ci.subHint ? `<div class="muted" style="font-size:0.72rem;">└ ${E.escapeHtml(ci.subHint)}</div>` : ''}</td>
                        <td>${canJump ? `<button type="button" class="lot-jump-btn" data-jump-lot="${E.escapeHtml(ci.lotNo)}" data-jump-exp="${E.escapeHtml(expKey)}" title="點擊查看批號詳情">🔍 ${E.escapeHtml(ci.lotNo)}</button>` : `<code>${E.escapeHtml(ci.lotNo || '--')}</code>`}${rowDeductBadge}</td>
                        <td style="white-space:nowrap;">${E.escapeHtml(ci.inDate || '--')}</td>
                        <td title="${E.escapeHtml(txTip)}">${E.escapeHtml(cleanSrc)}</td>
                        <td class="num"><strong>${ci.qty}</strong></td>
                      </tr>`;
                    }).join('')}
                  </tbody>
                </table>`;

            return `
              <tr class="${trCls} mat-row-clickable" data-exp-toggle="${E.escapeHtml(expKey)}" title="點擊展開零組件">
                <td><span class="mat-exp-arrow">${isOpen ? '▼' : '▶'}</span><strong>${E.escapeHtml(r.itemCode)}</strong>${tag}${compHintBadge}</td>
                <td>${lotCellHtml}</td>
                <td>${E.escapeHtml(r.inDate || '--')}</td>
                <td><strong>${r.qty}</strong></td>
              </tr>
              <tr class="comp-drawer-row ${isOpen ? '' : 'hidden'}" data-exp-panel="${E.escapeHtml(expKey)}">
                <td colspan="4">
                  <div class="comp-drawer-box">
                    <div class="comp-drawer-head">
                      <div>
                        <strong>🔩 零組件</strong>
                        ${compRes.mode === 'BOM_REF' ? `<span class="badge badge-blue" style="margin-left:4px;">BOM 推估</span>` : ''}
                      </div>
                      <div style="display:flex; gap:6px; flex-wrap:wrap; align-items:center;">
                        ${S.auth.isAuthorized && undeductedComps.length > 0 ? `<button type="button" class="btn btn-danger btn-sm" data-deduct-comp-sid="${E.escapeHtml(sc.schedId)}" data-deduct-comp-idx="${rIdx}">📉 補扣(${undeductedComps.length})</button>` : ''}
                        ${allCompsDeducted ? `<span class="badge badge-green">✅ 已扣</span>` : ''}
                        ${S.auth.isAuthorized ? `<button type="button" class="btn btn-outline btn-sm" data-edit-comp-sid="${E.escapeHtml(sc.schedId)}" data-edit-comp-idx="${rIdx}">✏️ 修改</button>` : ''}
                      </div>
                    </div>
                    ${selfSrcLine ? `<div class="comp-self-meta">${selfSrcLine}</div>` : ''}
                    ${compSubHtml}
                  </div>
                </td>
              </tr>`;
          }).join('');

      const lineBadgeHtml = !isSingleLine
        ? `<span class="badge badge-blue" style="margin-right:4px;">#${E.escapeHtml(sc.poLine || sc.lineNo || (idx + 1))}</span>`
        : '';

      return `
        <div class="order-line-item-card light-${info.light}">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px; flex-wrap:wrap;">
            <div>
              ${lineBadgeHtml}<strong style="font-size:1.08rem;">${E.escapeHtml(sc.itemCode)}</strong>
              ${sc.invoiceNo ? `<span class="badge badge-blue" style="margin-left:6px;">${E.escapeHtml(sc.invoiceNo)}</span>` : ''}
              <span class="muted" style="font-size:0.84rem; margin-left:8px;">出貨日：${E.escapeHtml(sc.dueDate || '待排期')}</span>
              ${formatItemSpecHtml(it || { drawingNo: sc.drawingNo, partNo: sc.partNo })}
              <div class="od-ship-qty-row">出貨數 <strong>${qty}</strong></div>
            </div>
            <div style="display:flex; gap:6px; align-items:center; flex-wrap:wrap;">
              ${info.light === 'RED' ? `<span class="badge badge-red">🔴 ${E.escapeHtml(info.label)}</span>` : (lightBadgeMap[info.light] || '')}
              ${S.auth.isAuthorized ? `<button type="button" class="btn btn-outline btn-sm" data-od-note="${E.escapeHtml(sc.schedId)}">📝 備註</button>` : ''}
              ${showBackfillBtn ? `<button type="button" class="btn btn-danger btn-sm" data-od-deduct="${E.escapeHtml(sc.schedId)}" data-od-deduct-qty="${unDeductedQty}">🚚 補扣(${unDeductedQty})</button>` : ''}
              ${showBackfillBtn && isAdmin ? `<button type="button" class="btn btn-outline btn-sm" data-od-exempt="${E.escapeHtml(sc.schedId)}" title="免補扣">📌 免扣</button>` : ''}
            </div>
          </div>

          ${sc.customNote ? `<div class="info-callout" style="margin-top:8px;">📝 <strong>備註：</strong>${E.escapeHtml(sc.customNote)}</div>` : ''}
          ${info.shortageText ? `<div class="${info.light === 'YELLOW' ? 'yellow-callout' : 'warn-callout'}">⚠️ ${info.light === 'ISSUE' ? '異常：' : '缺料：'}<strong>${E.escapeHtml(info.shortageText)}</strong></div>` : ''}

          <div class="mat-trace-box">
            <div class="mat-trace-head">
              <div><strong>🧾 用料批號</strong>${sc.manualOverride ? ` <span class="badge badge-blue">🔒 已鎖定</span>` : ''}</div>
              ${S.auth.isAuthorized ? `<button type="button" class="btn btn-outline btn-sm" data-od-mat="${E.escapeHtml(sc.schedId)}">✏️ 修改</button>` : ''}
            </div>
            ${explainTxt ? `<div class="mat-trace-sub">${explainTxt}</div>` : ''}
            <table class="mat-trace-table">
              <thead><tr><th>料號</th><th>批號</th><th>日期</th><th>用量</th></tr></thead>
              <tbody>${matRowsHtml}</tbody>
            </table>
          </div>
        </div>`;
    }).join('');

    const wrap = document.createElement('div');
    wrap.className = 'wms-modal-backdrop';
    wrap.innerHTML = `
      <div class="wms-modal wide">
        <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px;">
          <div style="flex:1 1 auto;">
            <h3 style="margin:0;">📋 訂單：${E.escapeHtml(orderNo + headerLineSuffix)}</h3>
            <div class="muted" style="font-size:0.86rem; margin-top:4px; display:flex; gap:16px; flex-wrap:wrap; align-items:center;">
              <span>接單：${E.escapeHtml(targetSc.orderDate || '--')}</span>
              <span>訂單總數：<strong>${poTotalNum}</strong></span>
              ${sameOrderLines.length > 1 ? `<span>共 ${sameOrderLines.length} 批</span>` : ''}
            </div>
            ${customNote ? `<div class="muted" style="font-size:0.82rem; margin-top:2px;">${E.escapeHtml(customNote)}</div>` : ''}
          </div>
          <button type="button" class="btn btn-outline btn-sm" id="od-close-x">✕</button>
        </div>
        <div style="margin-top:12px;">${linesHtml}</div>
        <div class="wms-modal-actions">
          ${hasRelJump() ? `<button type="button" class="wms-rel-back-btn" id="od-rel-back">⬅️ 上一頁</button>` : ''}
          ${isAdmin ? `<button type="button" class="btn btn-primary" id="od-edit-order">✏️ 修改訂單</button>` : ''}
          <button type="button" class="btn btn-outline" id="od-close">關閉</button>
        </div>
      </div>`;

    document.body.appendChild(wrap);
    const closeOnly = () => wrap.remove();
    const closeDismiss = () => {
      const top = peekRelJump();
      if (top && top.type === 'TRACE') popRelJump();
      wrap.remove();
    };
    wrap.querySelector('#od-close-x').addEventListener('click', closeDismiss);
    wrap.querySelector('#od-close').addEventListener('click', closeDismiss);
    wrap.addEventListener('click', e => { if (e.target === wrap) closeDismiss(); });
    const relBackBtn = wrap.querySelector('#od-rel-back');
    if (relBackBtn) relBackBtn.addEventListener('click', () => execRelBack(closeOnly));

    wrap.querySelectorAll('[data-exp-toggle]').forEach(tr => {
      tr.addEventListener('click', () => {
        const key = tr.dataset.expToggle;
        const panel = wrap.querySelector(`[data-exp-panel="${CSS.escape(key)}"]`);
        if (!panel) return;
        const willOpen = panel.classList.contains('hidden');
        panel.classList.toggle('hidden', !willOpen);
        const arrow = tr.querySelector('.mat-exp-arrow');
        if (arrow) arrow.textContent = willOpen ? '▼' : '▶';
      });
    });

    // 點擊批號直接跳轉批號追溯；按「上一頁」退回原分頁並自動重新開啟此訂單詳情視窗
    wrap.querySelectorAll('[data-jump-lot]').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        const lot = btn.dataset.jumpLot;
        const backExp = btn.dataset.jumpExp || autoExpandKey || '';
        pushRelJump({
          type: 'ORDER_MODAL',
          tab: (S.ui && S.ui.activeTab) || 'readiness',
          readinessSubView: CState.readinessSubView,
          schedId,
          expandKey: backExp
        });
        closeOnly();
        switchTabSafe('trace', { skipClearRel: true });
        updateTraceBackBtn();
        const inp = document.getElementById('trace-lot-input');
        const runBtn = document.getElementById('btn-run-trace');
        if (inp) inp.value = lot;
        if (runBtn) runBtn.click();
      });
    });

    wrap.querySelectorAll('[data-edit-comp-sid]').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        closeOnly();
        openEditRowComponentsModal(btn.dataset.editCompSid, Number(btn.dataset.editCompIdx));
      });
    });

    wrap.querySelectorAll('[data-deduct-comp-sid]').forEach(btn => {
      btn.addEventListener('click', async e => {
        e.stopPropagation();
        closeOnly();
        await handleDeductComponentsStock(btn.dataset.deductCompSid, Number(btn.dataset.deductCompIdx), true);
      });
    });

    const editBtn = wrap.querySelector('#od-edit-order');
    if (editBtn) editBtn.addEventListener('click', () => { closeOnly(); W.openEditOrderModal && W.openEditOrderModal(orderNo); });

    wrap.querySelectorAll('[data-od-mat]').forEach(btn => {
      btn.addEventListener('click', () => { closeOnly(); openEditMaterialBreakdownModal(btn.dataset.odMat); });
    });
    wrap.querySelectorAll('[data-od-note]').forEach(btn => {
      btn.addEventListener('click', () => {
        closeOnly();
        openOrderNoteModal(btn.dataset.odNote);
      });
    });
    wrap.querySelectorAll('[data-od-deduct]').forEach(btn => {
      btn.addEventListener('click', async () => {
        closeOnly();
        await handleBackfillDeductClosedSchedule(btn.dataset.odDeduct, Number(btn.dataset.odDeductQty) || 0, true);
      });
    });
    wrap.querySelectorAll('[data-od-exempt]').forEach(btn => {
      btn.addEventListener('click', async () => {
        closeOnly();
        await handleMarkScheduleDeductExempt(btn.dataset.odExempt, true);
      });
    });
  }

  /* ==================== 7. 到期自動結案（同步扣庫房非 Excel 批）與異常回報 ==================== */
  async function checkAndAutoCloseSchedules() {
    if (!S.auth.isAuthorized || CState.isCheckingAutoClose) return;
    ensureIndexes();
    const today = localTodayStr(0);
    const updates = {};
    const closedNames = [];
    const ts = serverNow();
    let globalAllocMap = null;

    const whAutoClosePool = {};
    Object.entries(S.computed.whStock || {}).forEach(([c, q]) => {
      whAutoClosePool[c] = E.roundQty(Math.max(0, Number(q) || 0));
    });

    const whNonExcelPool = {};
    Idx.whLotsByItem.forEach((arr, code) => {
      const manual = arr.filter(x => x.qty > 0.0001 && !isWhExcelSyncedLot(code, x.lotNo)).map(x => ({ lotNo: x.lotNo, qty: x.qty }));
      if (manual.length) whNonExcelPool[code] = manual;
    });

    const candidates = Object.values(S.schedules || {})
      .filter(sc => sc && sc.status !== 'CLOSED' && sc.status !== 'AUTO_CLOSED' && !sc.issueFlag && !sc.reopenedAt)
      .sort((a, b) => {
        const da = /^\d{4}-\d{2}-\d{2}$/.test(a.dueDate || '') ? a.dueDate : '9999-99-99';
        const db = /^\d{4}-\d{2}-\d{2}$/.test(b.dueDate || '') ? b.dueDate : '9999-99-99';
        return da.localeCompare(db) || (Number(a.priority || 50) - Number(b.priority || 50)) || String(a.schedId).localeCompare(String(b.schedId));
      });

    candidates.forEach(sc => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(sc.dueDate || ''))) return;
      if (sc.dueDate > today) return;

      const qty = E.roundQty(Number(sc.qty) || 0);
      const shipped = E.roundQty(Number(sc.shippedQty) || 0);
      const remNeeded = E.roundQty(Math.max(0, qty - shipped));
      if (remNeeded <= 0.0001) return;

      const toWh = getScheduleDeliveredToWhQty(sc.schedId);
      const poolAvail = E.roundQty(whAutoClosePool[sc.itemCode] || 0);

      if (toWh >= remNeeded - 0.0001 || poolAvail >= remNeeded - 0.0001) {
        whAutoClosePool[sc.itemCode] = E.roundQty(Math.max(0, poolAvail - remNeeded));

        updates[`public_view/schedules/${sc.schedId}/status`] = 'CLOSED';
        updates[`public_view/schedules/${sc.schedId}/closeType`] = 'DUE_WH_READY';
        updates[`public_view/schedules/${sc.schedId}/preCloseShippedQty`] = shipped;
        updates[`public_view/schedules/${sc.schedId}/shippedQty`] = Math.max(shipped, qty);
        updates[`public_view/schedules/${sc.schedId}/closedAt`] = ts;
        updates[`public_view/schedules/${sc.schedId}/autoClosedAt`] = ts;
        updates[`public_view/schedules/${sc.schedId}/closedReason`] = '已達出貨日且交庫房自動收檔';

        if (!Array.isArray(sc.materialBreakdown) || sc.materialBreakdown.length === 0) {
          if (!globalAllocMap) globalAllocMap = computeGlobalOrderMaterialAllocations(false);
          const pack = globalAllocMap[sc.schedId];
          if (pack && Array.isArray(pack.rows) && pack.rows.length > 0) {
            updates[`public_view/schedules/${sc.schedId}/materialBreakdown`] = pack.rows;
            updates[`public_view/schedules/${sc.schedId}/fgUsedSnapshot`] = pack.fgUsed || 0;
            updates[`public_view/schedules/${sc.schedId}/needProduceSnapshot`] = pack.needProduce || 0;
            updates[`public_view/schedules/${sc.schedId}/snapshotAt`] = ts;
            updates[`public_view/schedules/${sc.schedId}/snapshotSource`] = 'FIFO_AUTO_CLOSE';
          }
        }

        let needOut = remNeeded;
        const availManualLots = whNonExcelPool[sc.itemCode] || [];
        let subIdx = 0;

        const deductLotObj = (l, cap) => {
          if (!l || l.qty <= 0.0001 || needOut <= 0.0001) return;
          const take = E.roundQty(Math.min(l.qty, needOut, cap || needOut));
          if (take <= 0.0001) return;
          l.qty = E.roundQty(l.qty - take);
          needOut = E.roundQty(needOut - take);
          subIdx++;

          const outTxId = `${genId('AOUT')}${subIdx > 1 ? '-' + subIdx : ''}`;
          const outLogId = genId('LOGAO');
          const outQId = genId('QAO');
          const outTx = {
            txId: outTxId, txType: 'OUTBOUND', location: 'WH', status: 'ACTIVE',
            txDate: sc.dueDate || today, itemCode: sc.itemCode,
            goodQty: take, scrapQty: 0, reworkQty: 0, lotNo: l.lotNo,
            schedId: sc.schedId, poNumber: getOrderNo(sc), poLine: sc.poLine || '',
            invoiceNo: sc.invoiceNo || '', consumedLots: [],
            source: 'AUTO_CLOSE_OUTBOUND', operatorAlias: '系統自動結案', createdAt: ts
          };
          const outAudit = {
            logId: outLogId, action: 'TX_CREATE', refTxId: outTxId,
            operatorEmail: S.auth.email, operatorAlias: '系統自動結案',
            customerOrTarget: `PO:${getOrderNo(sc)}`,
            reason: `自動結案同步扣除庫房批號（${l.lotNo}）`, serverTime: ts
          };
          updates[`public_view/transactions/${outTxId}`] = outTx;
          updates[`private_console/audit_logs/${outLogId}`] = outAudit;
          updates[`private_console/sync_queue/${outQId}`] = { ...outAudit, tx: outTx };
        };

        const snapRows = Array.isArray(sc.materialBreakdown) ? sc.materialBreakdown : [];
        snapRows.filter(r => r && r.itemCode === sc.itemCode && r.lotNo).forEach(r => {
          const hit = availManualLots.find(x => x.lotNo === r.lotNo);
          if (hit) deductLotObj(hit, Number(r.qty) || needOut);
        });
        for (const l of availManualLots) {
          if (needOut <= 0.0001) break;
          deductLotObj(l, needOut);
        }

        closedNames.push(`${getOrderNo(sc)}(${sc.itemCode})`);
      }
    });

    if (closedNames.length === 0) return;
    CState.isCheckingAutoClose = true;
    try {
      const logId = genId('LOGAC'), qId = genId('QAC');
      const logRec = {
        logId, action: 'SCHED_AUTO_CLOSE', refTxId: `AUTO-${closedNames.length}`,
        operatorEmail: S.auth.email, operatorAlias: '系統自動結案',
        customerOrTarget: '', reason: `已交庫房且達出貨日自動收檔並扣帳：${closedNames.join('、')}`, serverTime: ts
      };
      updates[`private_console/audit_logs/${logId}`] = logRec;
      updates[`private_console/sync_queue/${qId}`] = logRec;
      updates['private_console/sync_flags/mirrorDirty'] = true;
      await commitMultiPath(updates);
      E.showToast(`✅ 自動結案 ${closedNames.length} 筆並扣帳`, 'success');
    } catch {} finally {
      CState.isCheckingAutoClose = false;
    }
  }

  function openOrderNoteModal(schedId) {
    if (!S.auth.isAuthorized) return E.showToast('請先登入', 'error');
    const sc = S.schedules && S.schedules[schedId];
    if (!sc) return E.showToast('查無訂單', 'error');

    const wrap = document.createElement('div');
    wrap.className = 'wms-modal-backdrop';
    wrap.innerHTML = `
      <div class="wms-modal">
        <h3>📝 訂單備註：${E.escapeHtml(getOrderNo(sc))}${sc.poLine ? '#' + E.escapeHtml(sc.poLine) : ''} (${E.escapeHtml(sc.itemCode)})</h3>
        <textarea id="od-note-textarea" class="input" rows="4" placeholder="輸入備註">${E.escapeHtml(sc.customNote || '')}</textarea>
        <div class="wms-modal-actions">
          <button type="button" class="btn btn-outline" id="od-note-cancel">取消</button>
          <button type="button" class="btn btn-primary" id="od-note-save">💾 儲存</button>
        </div>
      </div>`;
    document.body.appendChild(wrap);
    const ta = wrap.querySelector('#od-note-textarea');
    ta.focus();
    const close = () => wrap.remove();
    wrap.querySelector('#od-note-cancel').addEventListener('click', () => { close(); openOrderDetailModal(schedId); });
    wrap.addEventListener('click', e => { if (e.target === wrap) { close(); openOrderDetailModal(schedId); } });
    wrap.querySelector('#od-note-save').addEventListener('click', async () => {
      const val = ta.value.trim();
      const ts = serverNow(), logId = genId(), qId = genId();
      const logRec = {
        logId, action: 'SCHED_NOTE', refTxId: schedId,
        operatorEmail: S.auth.email, operatorAlias: S.auth.alias,
        customerOrTarget: getOrderNo(sc), reason: val || '清除備註', serverTime: ts
      };
      try {
        await commitMultiPath({
          [`public_view/schedules/${schedId}/customNote`]: val || null,
          [`public_view/schedules/${schedId}/customNoteBy`]: val ? S.auth.alias : null,
          [`public_view/schedules/${schedId}/customNoteAt`]: val ? ts : null,
          [`private_console/audit_logs/${logId}`]: logRec,
          [`private_console/sync_queue/${qId}`]: logRec,
          'private_console/sync_flags/mirrorDirty': true
        });
        close();
        E.showToast(val ? '已儲存備註' : '已清除備註', 'success');
        openOrderDetailModal(schedId);
      } catch (err) { E.showToast('儲存失敗：' + err.message, 'error'); }
    });
  }

  async function handleReportOrResolveIssue(schedId) {
    if (!S.auth.isAuthorized) return E.showToast('請先登入', 'error');
    const sc = S.schedules && S.schedules[schedId];
    if (!sc) return;

    const ts = serverNow(), logId = genId('LOGIS'), qId = genId('QIS');
    if (sc.issueFlag) {
      if (S.auth.role !== 'admin') return E.showToast('權限不足，無法解除異常', 'error');
      if (!confirm(`解除 ${getOrderNo(sc)} 異常？`)) return;
      const logRec = { logId, action: 'SCHED_ISSUE_CLEAR', refTxId: schedId, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason: '解除異常標記', serverTime: ts };
      await commitMultiPath({
        [`public_view/schedules/${schedId}/issueFlag`]: false,
        [`public_view/schedules/${schedId}/issueReason`]: '',
        [`public_view/schedules/${schedId}/status`]: 'OPEN',
        [`private_console/audit_logs/${logId}`]: logRec,
        [`private_console/sync_queue/${qId}`]: logRec,
        'private_console/sync_flags/mirrorDirty': true
      });
      E.showToast('已解除異常', 'success');
      return;
    }

    const reason = await openReasonModal({
      title: `⚠️ 回報出貨異常：${getOrderNo(sc)} (${sc.itemCode})`,
      message: '標記後不自動結案，月曆亮紅燈。',
      placeholder: '輸入異常原因',
      confirmText: '標記異常'
    });
    if (!reason) return;

    const logRec = { logId, action: 'SCHED_ISSUE_REPORT', refTxId: schedId, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason, serverTime: ts };
    await commitMultiPath({
      [`public_view/schedules/${schedId}/issueFlag`]: true,
      [`public_view/schedules/${schedId}/issueReason`]: reason,
      [`public_view/schedules/${schedId}/issueBy`]: S.auth.alias,
      [`public_view/schedules/${schedId}/status`]: 'ISSUE',
      [`private_console/audit_logs/${logId}`]: logRec,
      [`private_console/sync_queue/${qId}`]: logRec,
      'private_console/sync_flags/mirrorDirty': true
    });
    E.showToast('異常', 'error');
  }

  /* ==================== 8. 電腦 Excel 11 欄自動導入與範本下載 ==================== */
  function downloadExcelTemplate() {
    const d0 = localTodayStr(0), d7 = localTodayStr(7), d14 = localTodayStr(14);
    const headers = ['型號', '料號', '圖號', '收到訂單日', 'PO NUMBER', 'PO LINE', '訂單總數', 'INVOICE', '出貨日', '出貨數量', '批號(選填)'];
    const sampleRows = [
      ['400-PAD', 'P-40001', 'DWG-400A', d0, 'PO-20261220', '1', 100, 'INV-261201', d7, 40, ''],
      ['400-PAD', 'P-40001', 'DWG-400A', d0, 'PO-20261220', '1', 100, 'INV-261202', d14, 60, '']
    ];
    if (typeof XLSX !== 'undefined') {
      const wb = XLSX.utils.book_new();
      const ws = XLSX.utils.aoa_to_sheet([headers, ...sampleRows]);
      ws['!cols'] = [{ wch: 14 }, { wch: 14 }, { wch: 14 }, { wch: 13 }, { wch: 16 }, { wch: 10 }, { wch: 10 }, { wch: 14 }, { wch: 13 }, { wch: 10 }, { wch: 14 }];
      XLSX.utils.book_append_sheet(wb, ws, '出貨匯入格式');
      XLSX.writeFile(wb, '出貨導入範本.xlsx');
      E.showToast('已下載「出貨導入範本.xlsx」', 'success');
    } else {
      const csv = '\uFEFF' + [headers, ...sampleRows].map(r => r.join(',')).join('\n');
      const a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' }));
      a.download = '出貨導入範本.csv';
      a.click();
    }
  }

  function parseExcelDateValue(v) {
    if (v === null || v === undefined || v === '') return '';
    if (v instanceof Date && !isNaN(v.getTime())) return formatLocalYmd(v);
    if (typeof v === 'number' && v > 20000 && v < 80000) {
      const utc = new Date(Math.round((v - 25569) * 86400 * 1000));
      const pad = n => String(n).padStart(2, '0');
      return `${utc.getUTCFullYear()}-${pad(utc.getUTCMonth() + 1)}-${pad(utc.getUTCDate())}`;
    }
    const s = String(v).trim().replace(/[./]/g, '-');
    const mYmd = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (mYmd) return `${mYmd[1]}-${mYmd[2].padStart(2, '0')}-${mYmd[3].padStart(2, '0')}`;
    const mMdy = s.match(/^(\d{1,2})-(\d{1,2})-(\d{4})/);
    if (mMdy) return `${mMdy[3]}-${mMdy[1].padStart(2, '0')}-${mMdy[2].padStart(2, '0')}`;
    return '';
  }

  function mapExcelRowFields(rawRow) {
    const normMap = {};
    Object.keys(rawRow || {}).forEach(k => {
      normMap[String(k).trim().toLowerCase().replace(/[\s_\-()（）'’]+/g, '')] = rawRow[k];
    });
    const pick = (keys) => {
      for (const k of keys) {
        if (normMap[k] !== undefined && normMap[k] !== null && String(normMap[k]).trim() !== '') return normMap[k];
      }
      return '';
    };
    const poQty = E.roundQty(parseNumOrExpr(pick(['訂單總數', 'poqty', 'orderqty', '總數']), 0));
    const shipQty = E.roundQty(parseNumOrExpr(pick(['出貨數量', 'deliveryqty', '數量', '出貨數', '排程數量', 'qty', 'quantity']), 0));
    return {
      model: String(pick(['型號', 'component', '型號代碼', 'model', 'itemcode'])).trim(),
      partNo: String(pick(['料號', 'itemnumber', 'partno', 'partnumber', 'pn'])).trim(),
      drawingNo: String(pick(['圖號', 'dwg', 'drawingno', 'drawing'])).trim(),
      orderDate: parseExcelDateValue(pick(['收到訂單日', 'podate', 'orderdate', '接單日'])),
      poNumber: String(pick(['ponumber', 'pono', 'po', '訂單號碼', '訂單編號'])).trim(),
      poLine: String(pick(['poline', 'line', 'lineno', '項次'])).trim(),
      poQty: poQty || shipQty,
      invoiceNo: String(pick(['invoice', 'invoiceno', 'inv', '發票'])).trim(),
      shipDate: parseExcelDateValue(pick(['出貨日', 'planshipment', '預計出貨日', 'shipdate', 'duedate', '日期'])) || localTodayStr(0),
      qty: shipQty || poQty,
      lotNo: String(pick(['批號', '批號選填', '出貨批號', 'lot', 'lotno'])).trim(),
      note: String(pick(['備註', '說明', 'note', 'remark'])).trim()
    };
  }

  function openExcelImportModal(defaultMode = 'OUTBOUND') {
    if (!S.auth.isAuthorized) return E.showToast('請先登入', 'error');
    const isAdmin = S.auth.role === 'admin';

    const wrap = document.createElement('div');
    wrap.className = 'wms-modal-backdrop';
    wrap.innerHTML = `
      <div class="wms-modal wide">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
          <h3 style="margin:0;">📥 匯入 Excel</h3>
          <div style="display:flex; gap:6px;">
            <button type="button" class="btn btn-outline btn-sm" id="btn-dl-excel-tpl">⬇️ 下載範本</button>
            <button type="button" class="btn btn-outline btn-sm" id="btn-imp-close-x">✕</button>
          </div>
        </div>

        <div class="form-row-2">
          <div>
            <label>導入用途</label>
            <select id="imp-mode" class="input" data-no-search="1">
              <option value="SCHEDULE" ${defaultMode === 'SCHEDULE' ? 'selected' : ''}>📅 匯入出貨排程</option>
              <option value="OUTBOUND" ${defaultMode === 'OUTBOUND' ? 'selected' : ''}>🚚 出貨扣帳</option>
            </select>
          </div>
          <div id="imp-loc-col" class="${defaultMode === 'OUTBOUND' ? '' : 'hidden'}">
            <label>出貨扣帳庫別</label>
            <input type="hidden" id="imp-loc" value="WH" />
            <div class="input" style="background:#f8fafc; color:#334155; font-weight:700; display:flex; align-items:center;">🏬 庫房</div>
          </div>
        </div>
        <div class="excel-drop-zone" id="imp-drop-zone">
          <div style="font-size:1.4rem;">📄</div>
          <div style="font-weight:700; margin:4px 0;">選檔或拖曳 Excel</div>
          <div class="muted" id="imp-file-name">未選檔</div>
          <input type="file" id="imp-file-input" accept=".xlsx,.xls,.xlsm,.csv" style="display:none;" />
        </div>
        <div id="imp-preview-area"></div>
        <div class="wms-modal-actions">
          <button type="button" class="btn btn-outline" id="btn-imp-cancel">取消</button>
          <button type="button" class="btn btn-success" id="btn-imp-commit" disabled>✅ 確認導入</button>
        </div>
      </div>`;

    document.body.appendChild(wrap);
    const modeSel = wrap.querySelector('#imp-mode'), locSel = wrap.querySelector('#imp-loc'), locCol = wrap.querySelector('#imp-loc-col');
    const dropZone = wrap.querySelector('#imp-drop-zone'), fileInput = wrap.querySelector('#imp-file-input');
    const fileNameEl = wrap.querySelector('#imp-file-name'), previewEl = wrap.querySelector('#imp-preview-area'), commitBtn = wrap.querySelector('#btn-imp-commit');
    let parsedRecords = [];

    const analyzeAndRenderPreview = () => {
      if (!parsedRecords.length) { previewEl.innerHTML = ''; commitBtn.disabled = true; return; }
      const mode = modeSel.value;
      let validCount = 0;
      const rowsHtml = parsedRecords.map((r, idx) => {
        const matchedCode = findItemByCodeOrSpec(r.model, r.drawingNo, r.partNo);
        const resolvedCode = matchedCode || sanitizeFirebaseKey(r.model || r.partNo || r.drawingNo);
        r._resolvedCode = resolvedCode;
        r._error = !resolvedCode ? '缺型號' : (r.qty <= 0 ? '數量<=0' : (!matchedCode && !isAdmin ? '無此型號' : ''));
        if (!r._error) validCount++;
        return `
          <tr>
            <td>${idx + 1}</td>
            <td><strong>${E.escapeHtml(resolvedCode || '--')}</strong></td>
            <td>${E.escapeHtml(r.poNumber || '--')}${r.poLine ? '#' + E.escapeHtml(r.poLine) : ''}</td>
            <td>${E.escapeHtml(r.invoiceNo || '--')}</td>
            <td>${E.escapeHtml(r.orderDate || '--')}</td>
            <td>${E.escapeHtml(r.shipDate)}</td>
            <td class="num"><strong>${r.qty}</strong> / ${r.poQty}</td>
            <td>${r._error ? `<span class="badge badge-red">${E.escapeHtml(r._error)}</span>` : `<span class="badge badge-green">OK</span>`}</td>
          </tr>`;
      }).join('');

      previewEl.innerHTML = `
        <div class="excel-preview-wrap">
          <table class="data-table" style="font-size:0.78rem;">
            <thead><tr><th>#</th><th>型號</th><th>PO#LINE</th><th>INVOICE</th><th>接單日</th><th>出貨日</th><th class="num">出貨/總數</th><th>狀態</th></tr></thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        </div>`;
      commitBtn.disabled = validCount === 0;
      commitBtn.textContent = mode === 'OUTBOUND' ? `🚚 導入 ${validCount} 筆出貨` : `📅 導入 ${validCount} 筆排程`;
    };

    const handleFile = (file) => {
      if (!file || typeof XLSX === 'undefined') return E.showToast('無法讀取 Excel', 'error');
      fileNameEl.textContent = `已選取：${file.name}`;
      const reader = new FileReader();
      reader.onload = (ev) => {
        try {
          const wb = XLSX.read(new Uint8Array(ev.target.result), { type: 'array', cellDates: true });
          const rawRows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '' });
          parsedRecords = rawRows.map(mapExcelRowFields).filter(r => r.model || r.drawingNo || r.partNo || r.poNumber || r.qty > 0);
          analyzeAndRenderPreview();
        } catch (err) { E.showToast('解析失敗：' + err.message, 'error'); }
      };
      reader.readAsArrayBuffer(file);
    };

    modeSel.addEventListener('change', () => { locCol.classList.toggle('hidden', modeSel.value !== 'OUTBOUND'); analyzeAndRenderPreview(); });
    dropZone.addEventListener('click', () => fileInput.click());
    dropZone.addEventListener('dragover', e => { e.preventDefault(); dropZone.classList.add('dragover'); });
    dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragover'));
    dropZone.addEventListener('drop', e => { e.preventDefault(); dropZone.classList.remove('dragover'); if (e.dataTransfer.files[0]) handleFile(e.dataTransfer.files[0]); });
    fileInput.addEventListener('change', e => { if (e.target.files[0]) handleFile(e.target.files[0]); });
    wrap.querySelector('#btn-dl-excel-tpl').addEventListener('click', downloadExcelTemplate);
    const close = () => wrap.remove();
    wrap.querySelector('#btn-imp-close-x').addEventListener('click', close);
    wrap.querySelector('#btn-imp-cancel').addEventListener('click', close);

    commitBtn.addEventListener('click', async () => {
      const validRows = parsedRecords.filter(r => !r._error);
      if (!validRows.length) return;
      const mode = modeSel.value, loc = locSel.value, ts = serverNow(), updates = {};
      let itemsTouched = false;

      const itemsMap = S.items || {};
      if (isAdmin) {
        validRows.forEach(r => {
          const c = r._resolvedCode;
          if (!itemsMap[c] && !updates[`public_view/items/${c}`]) {
            updates[`public_view/items/${c}`] = { code: c, name: r.model || c, type: 'FG', unit: '顆', drawingNo: r.drawingNo, partNo: r.partNo, whInitialQty: 0, initialQty: 0, safetyStock: 20, note: 'Excel導入建檔', archived: false, updatedAt: ts };
            itemsTouched = true;
          } else if (itemsMap[c]) {
            if (r.drawingNo && !itemsMap[c].drawingNo) { updates[`public_view/items/${c}/drawingNo`] = r.drawingNo; itemsTouched = true; }
            if (r.partNo && !itemsMap[c].partNo) { updates[`public_view/items/${c}/partNo`] = r.partNo; itemsTouched = true; }
          }
        });
      }

      if (mode === 'SCHEDULE') {
        const reservedIds = new Set(Object.keys(S.schedules || {}));
        validRows.forEach((r, idx) => {
          const poKey = sanitizeFirebaseKey(r.poNumber || `PO-${r.shipDate.replace(/-/g, '')}`);
          const lineKey = sanitizeFirebaseKey(r.poLine || String(idx + 1));
          const invKey = sanitizeFirebaseKey(r.invoiceNo);
          const existing = Object.values(S.schedules || {}).find(s =>
            s && String(s.poNumber || s.orderNo || '') === (r.poNumber || poKey) &&
            String(s.poLine || '') === (r.poLine || '') &&
            (!r.invoiceNo || String(s.invoiceNo || '').toLowerCase() === r.invoiceNo.toLowerCase())
          );
          let sid = existing ? existing.schedId : (invKey ? `${poKey}-L${lineKey}-${invKey}` : `${poKey}-L${lineKey}`);
          if (!existing) {
            let dup = 2;
            while (reservedIds.has(sid)) { sid = `${poKey}-L${lineKey}-${dup++}`; }
            reservedIds.add(sid);
          }
          const prevShip = existing ? (Number(existing.shippedQty) || 0) : 0;
          updates[`public_view/schedules/${sid}`] = {
            ...(existing || {}),
            schedId: sid, orderNo: r.poNumber || poKey, poNumber: r.poNumber || poKey, poLine: r.poLine || String(idx + 1),
            lineNo: Number(r.poLine) || (idx + 1), orderDate: r.orderDate, poQty: r.poQty, invoiceNo: r.invoiceNo,
            drawingNo: r.drawingNo || (itemsMap[r._resolvedCode] && itemsMap[r._resolvedCode].drawingNo) || '',
            partNo: r.partNo || (itemsMap[r._resolvedCode] && itemsMap[r._resolvedCode].partNo) || '',
            itemCode: r._resolvedCode, qty: r.qty, shippedQty: prevShip, dueDate: r.shipDate,
            priority: existing ? (Number(existing.priority) || 1) : 1,
            status: (existing && existing.issueFlag) ? 'ISSUE' : (prevShip >= r.qty ? 'CLOSED' : 'OPEN'),
            note: r.note || (existing && existing.note) || '', updatedAt: ts
          };
        });
        const logId = genId('LOGS'), qId = genId('QS');
        const logRec = { logId, action: 'SCHED_IMPORT', refTxId: `EXCEL-${validRows.length}`, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason: `Excel導入 ${validRows.length} 筆排程`, serverTime: ts };
        updates[`private_console/audit_logs/${logId}`] = logRec;
        updates[`private_console/sync_queue/${qId}`] = logRec;
      } else {
        const simLots = Object.assign({}, loc === 'WH' ? (S.computed.whLots || {}) : (S.computed.lots || {}));
        const schedShipAcc = {};
        const allocMapSnap = computeGlobalOrderMaterialAllocations(false);
        validRows.forEach((r, idx) => {
          const code = r._resolvedCode;
          let allocs = [];
          if (r.lotNo) {
            allocs = [{ lotNo: r.lotNo, qty: r.qty }];
            simLots[`${code}||${r.lotNo}`] = E.roundQty((simLots[`${code}||${r.lotNo}`] || 0) - r.qty);
          } else {
            const avail = Object.keys(simLots).filter(k => k.startsWith(`${code}||`) && simLots[k] > 0.0001)
              .map(k => ({ lotNo: k.split('||')[1], qty: E.roundQty(simLots[k]) }))
              .sort((a, b) => (a.lotNo === 'INIT' || a.lotNo === 'WH-INIT') ? -1 : a.lotNo.localeCompare(b.lotNo));
            let rem = r.qty;
            for (const a of avail) {
              if (rem <= 0.0001) break;
              const take = E.roundQty(Math.min(a.qty, rem));
              allocs.push({ lotNo: a.lotNo, qty: take });
              simLots[`${code}||${a.lotNo}`] = E.roundQty(simLots[`${code}||${a.lotNo}`] - take);
              rem = E.roundQty(rem - take);
            }
            if (rem > 0.0001) {
              const rawInv = (r.invoiceNo && String(r.invoiceNo).toUpperCase() !== 'TBD') ? r.invoiceNo : '';
              const fbLot = sanitizeFirebaseKey(rawInv || r.poNumber || '') || '無批號';
              if (allocs.length) allocs[allocs.length - 1].qty = E.roundQty(allocs[allocs.length - 1].qty + rem);
              else allocs.push({ lotNo: fbLot, qty: rem });
            }
          }
          const matchedSc = r.poNumber ? Object.values(S.schedules || {}).find(s =>
            s && s.status !== 'CLOSED' && s.itemCode === code &&
            (getOrderNo(s) === r.poNumber) && (!r.poLine || !s.poLine || String(s.poLine) === String(r.poLine)) &&
            (!r.invoiceNo || !s.invoiceNo || String(s.invoiceNo).toLowerCase() === r.invoiceNo.toLowerCase())
          ) : null;
          const matchedSchedId = matchedSc ? matchedSc.schedId : '';
          allocs.forEach((al, subIdx) => {
            const txId = `${genId('OUT')}-${idx + 1}${allocs.length > 1 ? 'B' + (subIdx + 1) : ''}`;
            const logId = genId('LOG'), qId = genId('Q');
            const tx = {
              txId, txType: 'OUTBOUND', location: loc, status: 'ACTIVE', txDate: r.shipDate, itemCode: code,
              goodQty: al.qty, scrapQty: 0, reworkQty: 0, lotNo: al.lotNo, schedId: matchedSchedId,
              poNumber: r.poNumber, poLine: r.poLine, invoiceNo: r.invoiceNo, drawingNo: r.drawingNo, partNo: r.partNo,
              consumedLots: [], operatorAlias: S.auth.alias, createdAt: ts
            };
            const auditRec = { logId, action: 'TX_CREATE', refTxId: txId, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: r.poNumber ? `PO:${r.poNumber}` : 'Excel出貨', reason: r.note || 'Excel導入出貨', serverTime: ts };
            updates[`public_view/transactions/${txId}`] = tx;
            updates[`private_console/audit_logs/${logId}`] = auditRec;
            updates[`private_console/sync_queue/${qId}`] = { ...auditRec, tx };
          });
          if (matchedSchedId) {
            const scObj = S.schedules[matchedSchedId];
            const prevAcc = schedShipAcc[matchedSchedId] != null ? schedShipAcc[matchedSchedId] : (Number(scObj.shippedQty) || 0);
            const nextShip = E.roundQty(prevAcc + r.qty);
            schedShipAcc[matchedSchedId] = nextShip;
            updates[`public_view/schedules/${matchedSchedId}/shippedQty`] = nextShip;
            if (nextShip >= Number(scObj.qty) - 0.0001 && !scObj.issueFlag) {
              updates[`public_view/schedules/${matchedSchedId}/status`] = 'CLOSED';
              updates[`public_view/schedules/${matchedSchedId}/closeType`] = 'MANUAL_OUTBOUND';
              updates[`public_view/schedules/${matchedSchedId}/preCloseShippedQty`] = prevAcc;
              updates[`public_view/schedules/${matchedSchedId}/closedAt`] = ts;
              updates[`public_view/schedules/${matchedSchedId}/closedReason`] = 'Excel導入出貨結案';
              if (!Array.isArray(scObj.materialBreakdown) || scObj.materialBreakdown.length === 0) {
                const pack = allocMapSnap[matchedSchedId];
                if (pack && pack.rows && pack.rows.length) {
                  updates[`public_view/schedules/${matchedSchedId}/materialBreakdown`] = pack.rows;
                  updates[`public_view/schedules/${matchedSchedId}/fgUsedSnapshot`] = pack.fgUsed || 0;
                  updates[`public_view/schedules/${matchedSchedId}/needProduceSnapshot`] = pack.needProduce || 0;
                  updates[`public_view/schedules/${matchedSchedId}/snapshotAt`] = ts;
                  updates[`public_view/schedules/${matchedSchedId}/snapshotSource`] = 'OUTBOUND_TX';
                }
              }
            }
          }
        });
      }

      if (itemsTouched) updates['private_console/sync_flags/itemsDirty'] = true;
      updates['private_console/sync_flags/mirrorDirty'] = true;

      try {
        await commitMultiPath(updates);
        close();
        E.showToast(`導入完成（${validRows.length} 筆）`, 'success');
        if (S.ui.activeTab === 'admin' && W.renderAdminPanel) W.renderAdminPanel();
        if (S.ui.activeTab === 'field' && W.renderFieldPanel) W.renderFieldPanel();
      } catch (err) { E.showToast('導入失敗：' + err.message, 'error'); }
    });
  }

  Object.assign(W, {
    ensureCalendarTabAndPanel,
    getScheduleLightInfo,
    renderUnifiedReadinessPanel,
    startReadinessObserver,
    getGroupedOrderPacks,
    renderShipReminderBar,
    renderCalendarPanel,
    isComponentDeductedActive,
    findInboundInfoForLot,
    resolveComponentsForBreakdownRow,
    openEditMaterialBreakdownModal,
    openEditRowComponentsModal,
    handleBackfillDeductClosedSchedule,
    handleMarkScheduleDeductExempt,
    handleDeductComponentsStock,
    enhanceTracePanelWithOrderHistory,
    startTraceObserver,
    openOrderDetailModal,
    checkAndAutoCloseSchedules,
    handleReportOrResolveIssue,
    openExcelImportModal
  });
})();
