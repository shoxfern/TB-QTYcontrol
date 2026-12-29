
/**
 * 現場物料與多階製程管理系統 - 模組 3/3：現場登錄、流水帳、BOM、主控台修復與生命週期 (wms-admin.js)
 * ----------------------------------------------------------------------
 * 效能優化重點：
 * 1. 按需渲染（Lazy Tab Render）：資料更新時僅重繪當前作用中的分頁，未開啟分頁標記 dirty，切換時即時刷新。
 * 2. 帳務健檢（collectAccountHealthIssues）改為 O(N) 數字分桶拼字比對＋依版本快取，免除 O(N^2) 卡頓。
 * 3. 流水帳與歷史舊單清單改為分批顯示（預設 80 筆＋「載入更多」）與防抖搜尋。
 * 4. 移除全域 document.body 監聽器，改於各表單／彈窗就緒時局部呼叫 scanAndEnhanceAllControls。
 * 5. bomObserver 安全 disconnect/observe 防迴圈；最終掛載為 window.AppConsole 保持 100% 相容。
 */

window.AppConsole = (function () {
  const W = window._WmsInternal;
  if (!W) {
    console.error('[WMS] 請先依序載入 wms-core.js 與 wms-orders.js，再載入 wms-admin.js');
    return {};
  }

  const {
    S, E, CState, Idx, LAST_WORKLOG_KEY,
    invalidateIndexes, invalidateAuditIndex, ensureIndexes,
    injectConsoleStyles, debounce,
    parseNumOrExpr, resolveAllCalcInputs, bindGlobalCalcSubmitGuard,
    normalizeFuzzy, isLikelyTypoPair, matchMultiKeywords,
    mountSearchCombo, scanAndEnhanceAllControls,
    localTodayStr, sanitizeFirebaseKey, formatItemSpecInline,
    getOrderNo, selectHasValue, isWhExcelManagedItem, isWhExcelSyncedLot,
    getAvailableLotsForItem, getOutboundQtyForSched,
    getSmartLotOptions, confirmNegativeLotGuard, autoAllocateFifoFromList,
    emailToKey, genId, serverNow, ensureFirebaseRefs, formatLocationFlow, formatOrderTag,
    openReasonModal, buildItemOptionsHtml, commitMultiPath, switchTabSafe,
    scrollActiveNavIntoView, bindNavScrollAutoCenter, renderSyncHealthBadges,
    computeGlobalOrderMaterialAllocations, getOrderMaterialPack,
    enhanceAndFilterInventoryTable, initSmartInventorySearch,
    ensureCalendarTabAndPanel, renderUnifiedReadinessPanel, startReadinessObserver,
    getGroupedOrderPacks, renderShipReminderBar, renderCalendarPanel,
    isComponentDeductedActive, findInboundInfoForLot,
    handleBackfillDeductClosedSchedule, handleMarkScheduleDeductExempt, handleDeductComponentsStock,
    enhanceTracePanelWithOrderHistory, startTraceObserver,
    openOrderDetailModal, checkAndAutoCloseSchedules, openExcelImportModal
  } = W;

  /* ==================== 1. 現場登錄（進貨 / 調撥 / 報工 / 出貨 / 獨立報廢 / 盤點） ==================== */
  function updateWhExcelManagedWarning(warnEl, locVal, itemCode) {
    if (!warnEl) return;
    if (locVal !== 'WH') {
      warnEl.classList.add('hidden');
      return;
    }
    const managed = isWhExcelManagedItem(itemCode);
    if (managed) {
      warnEl.className = 'warn-callout';
      warnEl.innerHTML = `🚨 <strong>${E.escapeHtml(itemCode)} 由 Excel 同步</strong>，請改 Excel 或選「現場帳」。`;
    } else {
      warnEl.className = 'yellow-callout';
      warnEl.innerHTML = `⚠️ Excel 同步品請直接改 Excel，避免重複扣。`;
    }
  }

  function renderFieldPanel() {
    const mount = document.getElementById('console-field-mount');
    if (!mount) return;
    if (!S.auth.isAuthorized) {
      mount.innerHTML = `<div class="empty-state">請先登入。</div>`;
      return;
    }

    const modes = [
      { id: 'INBOUND', ico: '📥', label: '進貨' },
      { id: 'TRANSFER', ico: '🔄', label: '調撥' },
      { id: 'WORKLOG', ico: '⚙️', label: '報工' },
      { id: 'OUTBOUND', ico: '🚚', label: '出貨' },
      { id: 'SCRAP', ico: '🗑️', label: '報廢' },
      { id: 'ADJUST', ico: '⚖️', label: '盤點' }
    ];

    const replaceBanner = CState.replacesTxId ? `
      <div class="replace-banner">
        <div><strong>🔁 重開</strong> 原單 <code>${E.escapeHtml(CState.replacesTxId)}</code></div>
        <button type="button" class="btn btn-outline btn-sm" id="btn-cancel-replace">取消</button>
      </div>` : '';

    mount.innerHTML = `
      <div class="panel-header">
        <h2>⚡ 現場登錄</h2>
        <div class="panel-actions">
          <button type="button" class="btn btn-outline btn-sm" id="btn-field-excel">📥 匯入 Excel</button>
        </div>
      </div>
      ${replaceBanner}
      <div class="field-mode-grid">
        ${modes.map(m => `
          <button type="button" class="big-mode-btn ${m.id === 'SCRAP' ? 'mode-scrap' : ''} ${CState.fieldType === m.id ? 'active' : ''}" data-fmode="${m.id}">
            <span class="ico">${m.ico}</span><span>${m.label}</span>
          </button>`).join('')}
      </div>
      <div class="card" id="field-form-card"></div>`;

    mount.querySelector('#btn-field-excel').addEventListener('click', () => openExcelImportModal('OUTBOUND'));
    const cancelRep = mount.querySelector('#btn-cancel-replace');
    if (cancelRep) cancelRep.addEventListener('click', () => { CState.replacesTxId = null; CState.reopenDraft = null; renderFieldPanel(); });
    mount.querySelectorAll('[data-fmode]').forEach(btn => {
      btn.addEventListener('click', () => {
        CState.fieldType = btn.dataset.fmode;
        if (CState.reopenDraft && CState.reopenDraft.mode !== CState.fieldType) CState.reopenDraft = null;
        renderFieldPanel();
      });
    });

    const card = mount.querySelector('#field-form-card');
    const draft = (CState.reopenDraft && CState.reopenDraft.mode === CState.fieldType) ? CState.reopenDraft : null;

    if (CState.fieldType === 'INBOUND') renderFieldInbound(card, draft);
    else if (CState.fieldType === 'TRANSFER') renderFieldTransfer(card, draft);
    else if (CState.fieldType === 'WORKLOG') renderFieldWorklog(card, draft);
    else if (CState.fieldType === 'OUTBOUND') renderFieldOutbound(card, draft);
    else if (CState.fieldType === 'SCRAP') renderFieldScrap(card, draft);
    else renderFieldAdjust(card, draft);

    scanAndEnhanceAllControls(card);
  }

  function renderFieldInbound(card, draft = null) {
    const initDate = (draft && draft.txDate) || localTodayStr(0);
    const initLoc = (draft && draft.location) || 'WH';
    const initItem = (draft && draft.itemCode) || '';
    const initQty = (draft && draft.qty != null) ? draft.qty : 1;
    const initLot = (draft && draft.lotNo) || `IN-${localTodayStr(0).replace(/-/g, '').slice(2)}`;

    card.innerHTML = `
      <form id="form-inbound">
        <h3 style="margin-top:0;">📥 進貨入庫</h3>
        <div class="form-row-2">
          <div><label>入庫日期</label><input type="date" id="fi-date" class="input" value="${E.escapeHtml(initDate)}" required /></div>
          <div>
            <label>入庫位置</label>
            <select id="fi-loc" class="input" data-no-search="1">
              <option value="WH" ${initLoc === 'WH' ? 'selected' : ''}>🏬 庫房帳</option>
              <option value="FLOOR" ${initLoc === 'FLOOR' ? 'selected' : ''}>🏭 現場帳</option>
            </select>
          </div>
        </div>
        <div class="form-row">
          <label>型號</label>
          <select id="fi-item" class="input" required>${buildItemOptionsHtml(null, initItem, 'DUAL')}</select>
        </div>
        <div class="form-row-2">
          <div><label>批號 / 單號</label><div id="fi-lot-slot"></div></div>
          <div><label>數量（可打算式）</label><input type="number" id="fi-qty" class="input" min="0.0001" step="0.0001" value="${initQty}" required /></div>
        </div>
        <div class="form-row-2">
          <div><label>廠商（選填）</label><input type="text" id="fi-supplier" class="input" placeholder="如：訓豐、金展..." /></div>
          <div><label>備註（選填）</label><input type="text" id="fi-note" class="input" placeholder="選填" /></div>
        </div>
        <button type="submit" class="btn btn-primary btn-block">✅ 送出</button>
      </form>`;

    const itemSel = card.querySelector('#fi-item');
    const locSel = card.querySelector('#fi-loc');
    const lotCombo = mountSearchCombo(card.querySelector('#fi-lot-slot'), {
      allowCustom: true, required: true, value: initLot, placeholder: '批號',
      options: getSmartLotOptions(itemSel.value, locSel.value, true)
    });
    const refreshLots = () => lotCombo.setOptions(getSmartLotOptions(itemSel.value, locSel.value, true));
    itemSel.addEventListener('change', refreshLots);
    locSel.addEventListener('change', refreshLots);

    card.querySelector('#form-inbound').addEventListener('submit', async e => {
      e.preventDefault();
      if (!resolveAllCalcInputs(card)) return;
      const itemCode = itemSel.value;
      const qty = E.roundQty(parseNumOrExpr(card.querySelector('#fi-qty').value, 0));
      const lotNo = lotCombo.getValue();
      if (!itemCode || !lotNo || qty <= 0) return E.showToast('請填型號、批號與數量', 'error');

      const ts = serverNow(), txId = genId('IN'), logId = genId('LOG'), qId = genId('Q');
      const tx = {
        txId, txType: 'INBOUND', location: locSel.value, status: 'ACTIVE',
        txDate: card.querySelector('#fi-date').value || localTodayStr(0),
        itemCode, goodQty: qty, scrapQty: 0, reworkQty: 0, lotNo, consumedLots: [],
        replacesTxId: CState.replacesTxId || '', operatorAlias: S.auth.alias, createdAt: ts
      };
      const audit = {
        logId, action: 'TX_CREATE', refTxId: txId, operatorEmail: S.auth.email, operatorAlias: S.auth.alias,
        customerOrTarget: card.querySelector('#fi-supplier').value.trim(),
        reason: card.querySelector('#fi-note').value.trim() || '現場進貨入庫', serverTime: ts
      };
      try {
        await commitMultiPath({
          [`public_view/transactions/${txId}`]: tx,
          [`private_console/audit_logs/${logId}`]: audit,
          [`private_console/sync_queue/${qId}`]: { ...audit, tx },
          'private_console/sync_flags/mirrorDirty': true
        });
        CState.replacesTxId = null;
        CState.reopenDraft = null;
        E.showToast(`進貨成功：${itemCode} +${qty}（${lotNo}）`, 'success');
        renderFieldPanel();
      } catch (err) { E.showToast('登錄失敗：' + err.message, 'error'); }
    });
  }

  function renderFieldTransfer(card, draft = null) {
    let dir = (draft && draft.transferDir) || 'WH_TO_FLOOR';
    const initDate = (draft && draft.txDate) || localTodayStr(0);
    const initItem = (draft && draft.itemCode) || '';
    const initQty = (draft && draft.qty != null) ? draft.qty : 1;
    const initSched = (draft && draft.schedId) || '';
    const openScheds = Object.values(S.schedules || {}).filter(s => s && s.status !== 'CLOSED' && s.status !== 'AUTO_CLOSED');

    card.innerHTML = `
      <form id="form-transfer">
        <h3 style="margin-top:0;">🔄 庫房 / 現場調撥</h3>
        <div class="transfer-dir-grid">
          <button type="button" class="dir-card-btn ${dir === 'WH_TO_FLOOR' ? 'active' : ''}" data-tdir="WH_TO_FLOOR">
            <strong>🏬 庫房 ➔ 🏭 現場</strong>
            <span>領料</span>
          </button>
          <button type="button" class="dir-card-btn ${dir === 'FLOOR_TO_WH' ? 'active' : ''}" data-tdir="FLOOR_TO_WH">
            <strong>🏭 現場 ➔ 🏬 庫房</strong>
            <span>繳庫</span>
          </button>
        </div>
        <div class="form-row-2">
          <div><label>調撥日期</label><input type="date" id="ft-date" class="input" value="${E.escapeHtml(initDate)}" required /></div>
          <div>
            <label>訂單（選填）</label>
            <select id="ft-sched" class="input">
              <option value="">-- 不綁訂單 --</option>
              ${openScheds.map(sc => `<option value="${E.escapeHtml(sc.schedId)}" ${sc.schedId === initSched ? 'selected' : ''}>${E.escapeHtml(getOrderNo(sc) + (sc.poLine ? '#' + sc.poLine : '') + ' — ' + sc.itemCode + ' × ' + sc.qty + ' (' + (sc.dueDate || '待排期') + ')')}</option>`).join('')}
            </select>
          </div>
        </div>
        <div class="form-row">
          <label>調撥型號</label>
          <select id="ft-item" class="input" required>${buildItemOptionsHtml(null, initItem, 'DUAL')}</select>
        </div>
        <div class="form-row-2">
          <div><label>來源批號</label><div id="ft-lot-slot"></div></div>
          <div>
            <div class="qty-label-row"><label>調撥數量</label><button type="button" class="qty-fill-btn" id="btn-ft-fill-all">全帶</button></div>
            <input type="number" id="ft-qty" class="input" min="0.0001" step="0.0001" value="${initQty}" required />
          </div>
        </div>
        <div class="form-row"><label>備註（選填）</label><input type="text" id="ft-note" class="input" placeholder="選填" /></div>
        <button type="submit" class="btn btn-primary btn-block">🔄 送出</button>
      </form>`;

    const itemSel = card.querySelector('#ft-item');
    const schedSel = card.querySelector('#ft-sched');
    const qtyInp = card.querySelector('#ft-qty');
    const getSourceLoc = () => dir === 'WH_TO_FLOOR' ? 'WH' : 'FLOOR';

    const lotCombo = mountSearchCombo(card.querySelector('#ft-lot-slot'), {
      allowCustom: true, required: true, value: (draft && draft.lotNo) || '', placeholder: '來源批號',
      options: getSmartLotOptions(itemSel.value, getSourceLoc(), true)
    });

    const syncLotList = (autoPickFirst = true) => {
      const opts = getSmartLotOptions(itemSel.value, getSourceLoc(), true);
      lotCombo.setOptions(opts);
      if (autoPickFirst) {
        const pos = opts.find(o => o.isPrimaryPos);
        lotCombo.setValue(pos ? pos.value : (opts[0] ? opts[0].value : ''), true);
      }
    };
    if (!(draft && draft.lotNo)) syncLotList(true);

    card.querySelectorAll('[data-tdir]').forEach(btn => {
      btn.addEventListener('click', () => {
        dir = btn.dataset.tdir;
        card.querySelectorAll('[data-tdir]').forEach(b => b.classList.toggle('active', b.dataset.tdir === dir));
        syncLotList(true);
      });
    });

    itemSel.addEventListener('change', () => syncLotList(true));
    schedSel.addEventListener('change', () => {
      const sc = S.schedules && S.schedules[schedSel.value];
      if (sc && selectHasValue(itemSel, sc.itemCode)) {
        itemSel.value = sc.itemCode;
        syncLotList(true);
        const rem = E.roundQty(Math.max(0, (Number(sc.qty) || 0) - (Number(sc.shippedQty) || 0)));
        if (rem > 0) qtyInp.value = String(rem);
      }
    });
    card.querySelector('#btn-ft-fill-all').addEventListener('click', () => {
      const lot = lotCombo.getValue();
      const map = getSourceLoc() === 'WH' ? (S.computed.whLots || {}) : (S.computed.lots || {});
      const avail = E.roundQty(map[`${itemSel.value}||${lot}`] || 0);
      if (avail > 0) qtyInp.value = String(avail);
      else E.showToast('此批無餘量', 'error');
    });

    card.querySelector('#form-transfer').addEventListener('submit', async e => {
      e.preventDefault();
      if (!resolveAllCalcInputs(card)) return;
      const itemCode = itemSel.value, lotNo = lotCombo.getValue();
      const qty = E.roundQty(parseNumOrExpr(qtyInp.value, 0));
      if (!itemCode || !lotNo || qty <= 0) return E.showToast('請填型號、批號與數量', 'error');

      if (!confirmNegativeLotGuard([{ itemCode, lotNo, location: getSourceLoc(), deductQty: qty }], '調撥')) return;

      const sc = schedSel.value ? S.schedules[schedSel.value] : null;
      const ts = serverNow(), txId = genId('TR'), logId = genId('LOG'), qId = genId('Q');
      const tx = {
        txId, txType: 'TRANSFER', transferDir: dir, location: dir === 'WH_TO_FLOOR' ? 'FLOOR' : 'WH',
        status: 'ACTIVE', txDate: card.querySelector('#ft-date').value || localTodayStr(0),
        itemCode, goodQty: qty, scrapQty: 0, reworkQty: 0, lotNo, consumedLots: [],
        schedId: sc ? sc.schedId : '', poNumber: sc ? getOrderNo(sc) : '', poLine: sc ? (sc.poLine || '') : '',
        invoiceNo: sc ? (sc.invoiceNo || '') : '', replacesTxId: CState.replacesTxId || '',
        operatorAlias: S.auth.alias, createdAt: ts
      };
      const audit = {
        logId, action: 'TX_CREATE', refTxId: txId, operatorEmail: S.auth.email, operatorAlias: S.auth.alias,
        customerOrTarget: dir === 'WH_TO_FLOOR' ? '庫房➔現場' : '現場➔庫房',
        reason: card.querySelector('#ft-note').value.trim() || '調撥作業', serverTime: ts
      };
      try {
        await commitMultiPath({
          [`public_view/transactions/${txId}`]: tx,
          [`private_console/audit_logs/${logId}`]: audit,
          [`private_console/sync_queue/${qId}`]: { ...audit, tx },
          'private_console/sync_flags/mirrorDirty': true
        });
        CState.replacesTxId = null;
        CState.reopenDraft = null;
        E.showToast(`調撥完成：${itemCode} × ${qty}`, 'success');
        renderFieldPanel();
      } catch (err) { E.showToast('調撥失敗：' + err.message, 'error'); }
    });
  }

  function renderFieldWorklog(card, draft = null) {
    const bomItems = Object.keys(S.boms || {})
      .filter(code => S.boms[code] && Array.isArray(S.boms[code].steps) && S.boms[code].steps.length > 0)
      .sort();

    if (bomItems.length === 0) {
      card.innerHTML = `<div class="empty-state">尚無 BOM，請先新增。</div>`;
      return;
    }

    let lastWk = null;
    try { lastWk = JSON.parse(localStorage.getItem(LAST_WORKLOG_KEY) || 'null'); } catch {}
    const initTarget = (draft && bomItems.includes(draft.itemCode))
      ? draft.itemCode
      : ((lastWk && bomItems.includes(lastWk.itemCode)) ? lastWk.itemCode : bomItems[0]);
    const initDate = (draft && draft.txDate) || localTodayStr(0);
    const initLot = (draft && draft.lotNo) || `WK-${localTodayStr(0).replace(/-/g, '').slice(2)}`;
    const initGood = (draft && draft.goodQty != null) ? draft.goodQty : 10;
    const initScrap = (draft && draft.scrapQty != null) ? draft.scrapQty : 0;
    const initRework = (draft && draft.reworkQty != null) ? draft.reworkQty : 0;
    const initDest = (draft && draft.location) || 'FLOOR';
    const openScheds = Object.values(S.schedules || {}).filter(s => s && s.status !== 'CLOSED' && s.status !== 'AUTO_CLOSED');

    card.innerHTML = `
      <form id="form-worklog">
        <h3 style="margin-top:0;">⚙️ 生產報工</h3>
        <div class="form-row-2">
          <div><label>報工日期</label><input type="date" id="fw-date" class="input" value="${E.escapeHtml(initDate)}" required /></div>
          <div>
            <label>生產品項</label>
            <select id="fw-item" class="input" required>
              ${bomItems.map(c => `<option value="${E.escapeHtml(c)}" ${c === initTarget ? 'selected' : ''}>${E.escapeHtml(c)}${S.items[c] && S.items[c].name && S.items[c].name !== c ? ' — ' + E.escapeHtml(S.items[c].name) : ''}</option>`).join('')}
            </select>
          </div>
        </div>
        <div class="form-row-2">
          <div><label>製程站別</label><select id="fw-step" class="input" data-no-search="1"></select></div>
          <div>
            <label>完工入庫</label>
            <select id="fw-dest" class="input" data-no-search="1">
              <option value="FLOOR" ${initDest === 'FLOOR' ? 'selected' : ''}>🏭 現場帳</option>
              <option value="WH" ${initDest === 'WH' ? 'selected' : ''}>🏬 庫房帳</option>
            </select>
          </div>
        </div>
        <div class="form-row-2">
          <div><label>產出批號</label><input type="text" id="fw-lot" class="input" value="${E.escapeHtml(initLot)}" required /></div>
          <div>
            <label>訂單（選填）</label>
            <select id="fw-sched" class="input">
              <option value="">-- 不綁訂單 --</option>
              ${openScheds.map(sc => `<option value="${E.escapeHtml(sc.schedId)}" ${draft && draft.schedId === sc.schedId ? 'selected' : ''}>${E.escapeHtml(getOrderNo(sc) + (sc.poLine ? '#' + sc.poLine : '') + ' — ' + sc.itemCode + ' × ' + sc.qty)}</option>`).join('')}
            </select>
          </div>
        </div>
        <div class="form-row-3">
          <div><label>良品數</label><input type="number" id="fw-good" class="input" min="0" step="0.0001" value="${initGood}" required /></div>
          <div><label>報廢數</label><input type="number" id="fw-scrap" class="input" min="0" step="0.0001" value="${initScrap}" /></div>
          <div><label>待重工數</label><input type="number" id="fw-rework" class="input" min="0" step="0.0001" value="${initRework}" /></div>
        </div>
        <div id="fw-mat-alloc-area" style="margin:10px 0;"></div>
        <div class="form-row"><label>備註（選填）</label><input type="text" id="fw-note" class="input" placeholder="選填" /></div>
        <button type="submit" class="btn btn-primary btn-block">⚙️ 送出</button>
      </form>`;

    const itemSel = card.querySelector('#fw-item');
    const stepSel = card.querySelector('#fw-step');
    const goodInp = card.querySelector('#fw-good');
    const scrapInp = card.querySelector('#fw-scrap');
    const reworkInp = card.querySelector('#fw-rework');
    const matArea = card.querySelector('#fw-mat-alloc-area');

    const getSteps = () => ((S.boms[itemSel.value] && S.boms[itemSel.value].steps) || []).slice().sort((a, b) => (a.seq || 0) - (b.seq || 0));

    const appendSplitLotRow = (rowsBox, matCode, initLotVal = '', initQtyVal = 0) => {
      const rowEl = document.createElement('div');
      rowEl.className = 'lot-split-row';
      rowEl.innerHTML = `
        <div class="fw-lot-slot"></div>
        <input type="number" class="input fw-c-qty" step="0.0001" min="0" value="${initQtyVal}" />
        <button type="button" class="btn btn-outline btn-sm btn-fw-del-row" title="刪除此批">✕</button>`;
      mountSearchCombo(rowEl.querySelector('.fw-lot-slot'), {
        allowCustom: true, value: initLotVal, placeholder: '原料批號',
        options: getSmartLotOptions(matCode, 'FLOOR', true)
      });
      rowEl.querySelector('.btn-fw-del-row').addEventListener('click', () => rowEl.remove());
      rowsBox.appendChild(rowEl);
      scanAndEnhanceAllControls(rowEl);
    };

    const refreshMatAllocation = () => {
      const steps = getSteps();
      const stepIdx = Number(stepSel.value) || 0;
      const st = steps[stepIdx];
      if (!st) { matArea.innerHTML = ''; return; }
      const totalRun = E.roundQty(parseNumOrExpr(goodInp.value, 0) + parseNumOrExpr(scrapInp.value, 0) + parseNumOrExpr(reworkInp.value, 0));
      const inputs = st.inputs || [];
      if (inputs.length === 0) {
        matArea.innerHTML = `<div class="info-callout">本站免領料。</div>`;
        return;
      }

      matArea.innerHTML = '';
      inputs.forEach(inp => {
        const reqQty = E.roundQty(totalRun * (Number(inp.qtyPerUnit) || 0));
        const avail = getAvailableLotsForItem(inp.itemCode, 'FLOOR');
        const allocs = reqQty > 0 ? autoAllocateFifoFromList(avail, reqQty) : [];

        const cardEl = document.createElement('div');
        cardEl.className = 'mat-alloc-card';
        cardEl.dataset.minpCode = inp.itemCode;
        cardEl.innerHTML = `
          <div class="mat-alloc-head">
            <div><strong>消耗原料：${E.escapeHtml(inp.itemCode)}</strong> <span class="badge badge-blue">應扣 ${reqQty}（單位 ${inp.qtyPerUnit}）</span></div>
            <button type="button" class="btn btn-outline btn-sm btn-fw-add-split">＋ 分攤批號</button>
          </div>
          <div class="fw-splits-box"></div>`;

        const splitsBox = cardEl.querySelector('.fw-splits-box');
        (allocs.length ? allocs : [{ lotNo: '', qty: reqQty }]).forEach(al => {
          appendSplitLotRow(splitsBox, inp.itemCode, al.lotNo, al.qty);
        });
        cardEl.querySelector('.btn-fw-add-split').addEventListener('click', () => {
          appendSplitLotRow(splitsBox, inp.itemCode, '', 0);
        });
        matArea.appendChild(cardEl);
      });
    };

    const refreshSteps = () => {
      const steps = getSteps();
      stepSel.innerHTML = steps.map((st, idx) => `<option value="${idx}">第 ${st.seq || (idx + 1)} 站：${E.escapeHtml(st.stepName || st.name || '加工')}${idx === steps.length - 1 ? '（末站入庫）' : ''}</option>`).join('');
      stepSel.value = String(steps.length - 1);
      refreshMatAllocation();
    };

    refreshSteps();
    itemSel.addEventListener('change', refreshSteps);
    stepSel.addEventListener('change', refreshMatAllocation);
    [goodInp, scrapInp, reworkInp].forEach(el => el.addEventListener('change', refreshMatAllocation));

    card.querySelector('#form-worklog').addEventListener('submit', async e => {
      e.preventDefault();
      if (!resolveAllCalcInputs(card)) return;
      const steps = getSteps();
      const stepIdx = Number(stepSel.value) || 0;
      const st = steps[stepIdx];
      const isFinalStep = stepIdx === steps.length - 1;
      const goodQty = E.roundQty(parseNumOrExpr(goodInp.value, 0));
      const scrapQty = E.roundQty(parseNumOrExpr(scrapInp.value, 0));
      const reworkQty = E.roundQty(parseNumOrExpr(reworkInp.value, 0));
      if (goodQty + scrapQty + reworkQty <= 0) return E.showToast('總數需大於 0', 'error');

      const consumedLots = [];
      matArea.querySelectorAll('.mat-alloc-card').forEach(cEl => {
        const cCode = cEl.dataset.minpCode;
        cEl.querySelectorAll('.lot-split-row').forEach(rEl => {
          const lotInp = rEl.querySelector('.wms-combo-input');
          const lot = lotInp ? lotInp.value.trim() : '';
          const q = E.roundQty(parseNumOrExpr(rEl.querySelector('.fw-c-qty').value, 0));
          if (cCode && lot && q > 0) consumedLots.push({ itemCode: cCode, lotNo: lot, qty: q });
        });
      });

      const guardAgg = {};
      consumedLots.forEach(c => {
        const k = `${c.itemCode}||${c.lotNo}`;
        if (!guardAgg[k]) guardAgg[k] = { itemCode: c.itemCode, lotNo: c.lotNo, location: 'FLOOR', deductQty: 0 };
        guardAgg[k].deductQty = E.roundQty(guardAgg[k].deductQty + c.qty);
      });
      if (!confirmNegativeLotGuard(Object.values(guardAgg), '報工扣料')) return;

      const sc = card.querySelector('#fw-sched').value ? S.schedules[card.querySelector('#fw-sched').value] : null;
      const ts = serverNow(), txId = genId('WK'), logId = genId('LOG'), qId = genId('Q');
      const tx = {
        txId, txType: 'WORKLOG', location: isFinalStep ? card.querySelector('#fw-dest').value : 'FLOOR',
        status: 'ACTIVE', txDate: card.querySelector('#fw-date').value || localTodayStr(0),
        itemCode: itemSel.value, stepSeq: st ? (st.seq || stepIdx + 1) : 1, stepName: st ? (st.stepName || st.name || '') : '',
        isFinalStep, goodQty, scrapQty, reworkQty, lotNo: card.querySelector('#fw-lot').value.trim(),
        consumedLots, schedId: sc ? sc.schedId : '', poNumber: sc ? getOrderNo(sc) : '',
        replacesTxId: CState.replacesTxId || '', operatorAlias: S.auth.alias, createdAt: ts
      };
      const audit = {
        logId, action: 'TX_CREATE', refTxId: txId, operatorEmail: S.auth.email, operatorAlias: S.auth.alias,
        customerOrTarget: tx.stepName, reason: card.querySelector('#fw-note').value.trim() || '生產報工', serverTime: ts
      };
      try {
        localStorage.setItem(LAST_WORKLOG_KEY, JSON.stringify({ itemCode: itemSel.value }));
        await commitMultiPath({
          [`public_view/transactions/${txId}`]: tx,
          [`private_console/audit_logs/${logId}`]: audit,
          [`private_console/sync_queue/${qId}`]: { ...audit, tx },
          'private_console/sync_flags/mirrorDirty': true
        });
        CState.replacesTxId = null;
        CState.reopenDraft = null;
        E.showToast(`報工成功：${itemSel.value} 良品 ${goodQty}`, 'success');
        renderFieldPanel();
      } catch (err) { E.showToast('報工失敗：' + err.message, 'error'); }
    });
  }

  function renderFieldOutbound(card, draft = null) {
    const initDate = (draft && draft.txDate) || localTodayStr(0);
    const initLoc = (draft && draft.location) || 'WH';
    const initItem = (draft && draft.itemCode) || '';
    const initQty = (draft && draft.qty != null) ? draft.qty : 1;
    const initInv = (draft && draft.invoiceNo) || '';
    const initSched = (draft && draft.schedId) || '';
    const openScheds = Object.values(S.schedules || {})
      .filter(s => s && s.status !== 'CLOSED' && s.status !== 'AUTO_CLOSED')
      .sort((a, b) => String(a.dueDate || '9999').localeCompare(String(b.dueDate || '9999')));

    card.innerHTML = `
      <form id="form-outbound">
        <h3 style="margin-top:0;">🚚 出貨扣帳</h3>
        <div class="form-row-2">
          <div><label>出貨日期</label><input type="date" id="fo-date" class="input" value="${E.escapeHtml(initDate)}" required /></div>
          <div>
            <label>扣帳庫別</label>
            <select id="fo-loc" class="input" data-no-search="1">
              <option value="WH" ${initLoc === 'WH' ? 'selected' : ''}>🏬 庫房帳</option>
              <option value="FLOOR" ${initLoc === 'FLOOR' ? 'selected' : ''}>🏭 現場帳</option>
            </select>
          </div>
        </div>
        <div id="fo-wh-warn" class="hidden"></div>
        <div class="form-row">
          <label>訂單（選填，自動帶數量）</label>
          <select id="fo-sched" class="input">
            <option value="">-- 不綁訂單 --</option>
            ${openScheds.map(sc => {
              const rem = E.roundQty(Math.max(0, (Number(sc.qty) || 0) - (Number(sc.shippedQty) || 0)));
              return `<option value="${E.escapeHtml(sc.schedId)}" ${sc.schedId === initSched ? 'selected' : ''}>${E.escapeHtml(getOrderNo(sc) + (sc.poLine ? '#' + sc.poLine : '') + (sc.invoiceNo ? ' [' + sc.invoiceNo + ']' : '') + ' — ' + sc.itemCode + ' 欠' + rem + ' (' + (sc.dueDate || '待排期') + ')')}</option>`;
            }).join('')}
          </select>
        </div>
        <div class="form-row-2">
          <div><label>出貨型號</label><select id="fo-item" class="input" required>${buildItemOptionsHtml(null, initItem, 'DUAL')}</select></div>
          <div><label>出貨批號</label><div id="fo-lot-slot"></div></div>
        </div>
        <div class="form-row-2">
          <div><label>出貨數量</label><input type="number" id="fo-qty" class="input" min="0.0001" step="0.0001" value="${initQty}" required /></div>
          <div><label>INVOICE / 客戶備註</label><input type="text" id="fo-inv" class="input" value="${E.escapeHtml(initInv)}" placeholder="如：26-EX-109" /></div>
        </div>
        <button type="submit" class="btn btn-success btn-block">🚚 送出</button>
      </form>`;

    const locSel = card.querySelector('#fo-loc');
    const whWarn = card.querySelector('#fo-wh-warn');
    const schedSel = card.querySelector('#fo-sched');
    const itemSel = card.querySelector('#fo-item');
    const qtyInp = card.querySelector('#fo-qty');
    const invInp = card.querySelector('#fo-inv');

    const lotCombo = mountSearchCombo(card.querySelector('#fo-lot-slot'), {
      allowCustom: true, required: true, value: (draft && draft.lotNo) || '', placeholder: '出貨批號',
      options: getSmartLotOptions(itemSel.value, locSel.value, true)
    });

    const syncLots = (autoPick = true) => {
      updateWhExcelManagedWarning(whWarn, locSel.value, itemSel.value);
      const opts = getSmartLotOptions(itemSel.value, locSel.value, true);
      lotCombo.setOptions(opts);
      if (autoPick) {
        const pos = opts.find(o => o.isPrimaryPos);
        lotCombo.setValue(pos ? pos.value : (opts[0] ? opts[0].value : ''), true);
      }
    };
    syncLots(!(draft && draft.lotNo));

    locSel.addEventListener('change', () => syncLots(true));
    itemSel.addEventListener('change', () => syncLots(true));
    schedSel.addEventListener('change', () => {
      const sc = S.schedules && S.schedules[schedSel.value];
      if (!sc) return;
      if (selectHasValue(itemSel, sc.itemCode)) { itemSel.value = sc.itemCode; syncLots(true); }
      const rem = E.roundQty(Math.max(0, (Number(sc.qty) || 0) - (Number(sc.shippedQty) || 0)));
      if (rem > 0) qtyInp.value = String(rem);
      if (sc.invoiceNo) invInp.value = sc.invoiceNo;
    });

    card.querySelector('#form-outbound').addEventListener('submit', async e => {
      e.preventDefault();
      if (!resolveAllCalcInputs(card)) return;
      const itemCode = itemSel.value, lotNo = lotCombo.getValue();
      const qty = E.roundQty(parseNumOrExpr(qtyInp.value, 0));
      if (!itemCode || !lotNo || qty <= 0) return E.showToast('請填型號、批號與數量', 'error');

      if (!confirmNegativeLotGuard([{ itemCode, lotNo, location: locSel.value, deductQty: qty }], '出貨扣帳')) return;

      const sc = schedSel.value ? S.schedules[schedSel.value] : null;
      const ts = serverNow(), txId = genId('OUT'), logId = genId('LOG'), qId = genId('Q');
      const tx = {
        txId, txType: 'OUTBOUND', location: locSel.value, status: 'ACTIVE',
        txDate: card.querySelector('#fo-date').value || localTodayStr(0),
        itemCode, goodQty: qty, scrapQty: 0, reworkQty: 0, lotNo, consumedLots: [],
        schedId: sc ? sc.schedId : '', poNumber: sc ? getOrderNo(sc) : '', poLine: sc ? (sc.poLine || '') : '',
        invoiceNo: invInp.value.trim() || (sc ? (sc.invoiceNo || '') : ''),
        replacesTxId: CState.replacesTxId || '', operatorAlias: S.auth.alias, createdAt: ts
      };
      const audit = {
        logId, action: 'TX_CREATE', refTxId: txId, operatorEmail: S.auth.email, operatorAlias: S.auth.alias,
        customerOrTarget: tx.poNumber ? `PO:${tx.poNumber}` : '現場出貨',
        reason: invInp.value.trim() ? `INV:${invInp.value.trim()}` : '正式出貨扣帳', serverTime: ts
      };

      const updates = {
        [`public_view/transactions/${txId}`]: tx,
        [`private_console/audit_logs/${logId}`]: audit,
        [`private_console/sync_queue/${qId}`]: { ...audit, tx },
        'private_console/sync_flags/mirrorDirty': true
      };

      if (sc) {
        const prevShip = E.roundQty(Number(sc.shippedQty) || 0);
        const nextShip = E.roundQty(prevShip + qty);
        updates[`public_view/schedules/${sc.schedId}/shippedQty`] = nextShip;
        if (nextShip >= (Number(sc.qty) || 0) - 0.0001 && !sc.issueFlag) {
          updates[`public_view/schedules/${sc.schedId}/status`] = 'CLOSED';
          updates[`public_view/schedules/${sc.schedId}/closeType`] = 'MANUAL_OUTBOUND';
          updates[`public_view/schedules/${sc.schedId}/preCloseShippedQty`] = prevShip;
          updates[`public_view/schedules/${sc.schedId}/closedAt`] = ts;
          updates[`public_view/schedules/${sc.schedId}/closedReason`] = '已出完貨結案';
          updates[`public_view/schedules/${sc.schedId}/reopenedAt`] = null;
          updates[`public_view/schedules/${sc.schedId}/reopenedReason`] = null;
          if (!Array.isArray(sc.materialBreakdown) || sc.materialBreakdown.length === 0) {
            const pack = getOrderMaterialPack(sc, computeGlobalOrderMaterialAllocations(false));
            if (pack && pack.rows && pack.rows.length) {
              updates[`public_view/schedules/${sc.schedId}/materialBreakdown`] = pack.rows;
              updates[`public_view/schedules/${sc.schedId}/fgUsedSnapshot`] = pack.fgUsed || 0;
              updates[`public_view/schedules/${sc.schedId}/needProduceSnapshot`] = pack.needProduce || 0;
              updates[`public_view/schedules/${sc.schedId}/snapshotAt`] = ts;
              updates[`public_view/schedules/${sc.schedId}/snapshotSource`] = 'OUTBOUND_TX';
            }
          }
        }
      }

      try {
        await commitMultiPath(updates);
        CState.replacesTxId = null;
        CState.reopenDraft = null;
        E.showToast(`出貨完成：${itemCode} × ${qty}`, 'success');
        renderFieldPanel();
      } catch (err) { E.showToast('出貨失敗：' + err.message, 'error'); }
    });
  }

  function renderFieldScrap(card, draft = null) {
    const quickReasons = ['外觀刮傷', '尺寸不良', '加工損壞', '摔傷/撞傷', '鏽蝕/變質', '品檢剔除'];
    const initDate = (draft && draft.txDate) || localTodayStr(0);
    const initLoc = (draft && draft.location) || 'FLOOR';
    const initItem = (draft && draft.itemCode) || '';
    const initQty = (draft && draft.qty != null) ? Math.abs(draft.qty) : 1;
    const initReason = (draft && draft.reason) || '';

    card.innerHTML = `
      <form id="form-scrap">
        <h3 style="margin-top:0; color:#991b1b;">🗑️ 報廢登記</h3>
        <div class="form-row-2">
          <div><label>報廢日期</label><input type="date" id="fs-date" class="input" value="${E.escapeHtml(initDate)}" required /></div>
          <div>
            <label>報廢庫別</label>
            <select id="fs-loc" class="input" data-no-search="1">
              <option value="FLOOR" ${initLoc === 'FLOOR' ? 'selected' : ''}>🏭 現場帳</option>
              <option value="WH" ${initLoc === 'WH' ? 'selected' : ''}>🏬 庫房帳</option>
            </select>
          </div>
        </div>
        <div id="fs-wh-warn" class="hidden"></div>
        <div class="form-row">
          <label>報廢型號</label>
          <select id="fs-item" class="input" required>${buildItemOptionsHtml(null, initItem, 'DUAL')}</select>
        </div>
        <div class="form-row-2">
          <div><label>報廢批號</label><div id="fs-lot-slot"></div></div>
          <div>
            <div class="qty-label-row">
              <label>數量（正數）</label>
              <button type="button" class="qty-fill-btn" id="btn-fs-fill-all">全帶</button>
            </div>
            <input type="number" id="fs-qty" class="input" min="0.0001" step="0.0001" value="${initQty}" required />
          </div>
        </div>
        <div class="form-row">
          <label>原因（必填）</label>
          <div class="reason-chip-bar">
            ${quickReasons.map(r => `<button type="button" class="reason-chip" data-rchip="${E.escapeHtml(r)}">${E.escapeHtml(r)}</button>`).join('')}
          </div>
          <input type="text" id="fs-reason" class="input" value="${E.escapeHtml(initReason)}" placeholder="輸入報廢原因" required />
        </div>
        <button type="submit" class="btn btn-danger btn-block">🗑️ 送出</button>
      </form>`;

    const locSel = card.querySelector('#fs-loc');
    const whWarn = card.querySelector('#fs-wh-warn');
    const itemSel = card.querySelector('#fs-item');
    const qtyInp = card.querySelector('#fs-qty');
    const reasonInp = card.querySelector('#fs-reason');

    const lotCombo = mountSearchCombo(card.querySelector('#fs-lot-slot'), {
      allowCustom: true, required: true, value: (draft && draft.lotNo) || '', placeholder: '報廢批號',
      options: getSmartLotOptions(itemSel.value, locSel.value, true)
    });

    const syncLots = (autoPick = true) => {
      updateWhExcelManagedWarning(whWarn, locSel.value, itemSel.value);
      const opts = getSmartLotOptions(itemSel.value, locSel.value, true);
      lotCombo.setOptions(opts);
      if (autoPick) {
        const pos = opts.find(o => o.isPrimaryPos);
        lotCombo.setValue(pos ? pos.value : (opts[0] ? opts[0].value : ''), true);
      }
    };
    syncLots(!(draft && draft.lotNo));

    locSel.addEventListener('change', () => syncLots(true));
    itemSel.addEventListener('change', () => syncLots(true));

    card.querySelector('#btn-fs-fill-all').addEventListener('click', () => {
      const lot = lotCombo.getValue();
      const map = locSel.value === 'WH' ? (S.computed.whLots || {}) : (S.computed.lots || {});
      const avail = E.roundQty(map[`${itemSel.value}||${lot}`] || 0);
      if (avail > 0) qtyInp.value = String(avail);
      else E.showToast('此批無餘量', 'error');
    });

    card.querySelectorAll('[data-rchip]').forEach(btn => {
      btn.addEventListener('click', () => {
        const tag = btn.dataset.rchip;
        const cur = reasonInp.value.trim();
        reasonInp.value = !cur ? tag : (cur.includes(tag) ? cur : `${cur}、${tag}`);
        reasonInp.focus();
      });
    });

    card.querySelector('#form-scrap').addEventListener('submit', async e => {
      e.preventDefault();
      if (!resolveAllCalcInputs(card)) return;
      const itemCode = itemSel.value;
      const lotNo = lotCombo.getValue();
      const qty = E.roundQty(parseNumOrExpr(qtyInp.value, 0));
      const reason = reasonInp.value.trim();
      if (!itemCode || !lotNo || qty <= 0 || !reason) {
        return E.showToast('請填完整資料', 'error');
      }

      const loc = locSel.value;
      if (!confirmNegativeLotGuard([{ itemCode, lotNo, location: loc, deductQty: qty }], '報廢')) return;

      const ts = serverNow(), txId = genId('SCR'), logId = genId('LOG'), qId = genId('Q');
      const tx = {
        txId, txType: 'ADJUST', subType: 'SCRAP', location: loc, status: 'ACTIVE',
        txDate: card.querySelector('#fs-date').value || localTodayStr(0),
        itemCode, goodQty: E.roundQty(-qty), scrapQty: qty, reworkQty: 0,
        lotNo, consumedLots: [], scrapReason: reason,
        replacesTxId: CState.replacesTxId || '', operatorAlias: S.auth.alias, createdAt: ts
      };
      const audit = {
        logId, action: 'TX_SCRAP', refTxId: txId, operatorEmail: S.auth.email, operatorAlias: S.auth.alias,
        customerOrTarget: loc === 'WH' ? '庫房報廢' : '現場報廢',
        reason: `報廢 ${qty}：${reason}`, serverTime: ts
      };
      try {
        await commitMultiPath({
          [`public_view/transactions/${txId}`]: tx,
          [`private_console/audit_logs/${logId}`]: audit,
          [`private_console/sync_queue/${qId}`]: { ...audit, tx },
          'private_console/sync_flags/mirrorDirty': true
        });
        CState.replacesTxId = null;
        CState.reopenDraft = null;
        E.showToast(`已登記報廢：${itemCode} -${qty}（${lotNo}）`, 'success');
        renderFieldPanel();
      } catch (err) { E.showToast('報廢登記失敗：' + err.message, 'error'); }
    });
  }

  function renderFieldAdjust(card, draft = null) {
    const initDate = (draft && draft.txDate) || localTodayStr(0);
    const initLoc = (draft && draft.location) || 'FLOOR';
    const initItem = (draft && draft.itemCode) || '';
    const initQty = (draft && draft.qty != null) ? draft.qty : 0;
    const initLot = (draft && draft.lotNo) || `ADJ-${localTodayStr(0).replace(/-/g, '').slice(2)}`;

    card.innerHTML = `
      <form id="form-adjust">
        <h3 style="margin-top:0;">⚖️ 盤點（+補 / -扣）</h3>
        <div class="form-row-2">
          <div><label>調整日期</label><input type="date" id="fa-date" class="input" value="${E.escapeHtml(initDate)}" required /></div>
          <div>
            <label>調整庫別</label>
            <select id="fa-loc" class="input" data-no-search="1">
              <option value="FLOOR" ${initLoc === 'FLOOR' ? 'selected' : ''}>🏭 現場帳</option>
              <option value="WH" ${initLoc === 'WH' ? 'selected' : ''}>🏬 庫房帳</option>
            </select>
          </div>
        </div>
        <div id="fa-wh-warn" class="hidden"></div>
        <div class="form-row-2">
          <div><label>調整型號</label><select id="fa-item" class="input" required>${buildItemOptionsHtml(null, initItem, 'DUAL')}</select></div>
          <div><label>批號</label><div id="fa-lot-slot"></div></div>
        </div>
        <div class="form-row-2">
          <div><label>差額（+10 / -5）</label><input type="number" id="fa-qty" class="input" step="0.0001" value="${initQty}" required /></div>
          <div><label>原因（必填）</label><input type="text" id="fa-reason" class="input" placeholder="輸入盤點原因" required /></div>
        </div>
        <button type="submit" class="btn btn-primary btn-block">⚖️ 送出</button>
      </form>`;

    const itemSel = card.querySelector('#fa-item');
    const locSel = card.querySelector('#fa-loc');
    const whWarn = card.querySelector('#fa-wh-warn');
    const lotCombo = mountSearchCombo(card.querySelector('#fa-lot-slot'), {
      allowCustom: true, required: true, value: initLot,
      options: getSmartLotOptions(itemSel.value, locSel.value, true)
    });
    const refreshLots = () => {
      updateWhExcelManagedWarning(whWarn, locSel.value, itemSel.value);
      lotCombo.setOptions(getSmartLotOptions(itemSel.value, locSel.value, true));
    };
    updateWhExcelManagedWarning(whWarn, locSel.value, itemSel.value);
    itemSel.addEventListener('change', refreshLots);
    locSel.addEventListener('change', refreshLots);

    card.querySelector('#form-adjust').addEventListener('submit', async e => {
      e.preventDefault();
      if (!resolveAllCalcInputs(card)) return;
      const itemCode = itemSel.value, lotNo = lotCombo.getValue();
      const qty = E.roundQty(parseNumOrExpr(card.querySelector('#fa-qty').value, 0));
      const reason = card.querySelector('#fa-reason').value.trim();
      if (!itemCode || !lotNo || Math.abs(qty) < 0.0001 || !reason) return E.showToast('請填完整資料', 'error');

      if (qty < 0 && !confirmNegativeLotGuard([{ itemCode, lotNo, location: locSel.value, deductQty: Math.abs(qty) }], '盤點扣減')) return;

      const ts = serverNow(), txId = genId('ADJ'), logId = genId('LOG'), qId = genId('Q');
      const tx = {
        txId, txType: 'ADJUST', location: locSel.value, status: 'ACTIVE',
        txDate: card.querySelector('#fa-date').value || localTodayStr(0),
        itemCode, goodQty: qty, scrapQty: 0, reworkQty: 0, lotNo, consumedLots: [],
        replacesTxId: CState.replacesTxId || '', operatorAlias: S.auth.alias, createdAt: ts
      };
      const audit = {
        logId, action: 'TX_CREATE', refTxId: txId, operatorEmail: S.auth.email, operatorAlias: S.auth.alias,
        customerOrTarget: locSel.value === 'WH' ? '庫房盤點' : '現場盤點', reason, serverTime: ts
      };
      try {
        await commitMultiPath({
          [`public_view/transactions/${txId}`]: tx,
          [`private_console/audit_logs/${logId}`]: audit,
          [`private_console/sync_queue/${qId}`]: { ...audit, tx },
          'private_console/sync_flags/mirrorDirty': true
        });
        CState.replacesTxId = null;
        CState.reopenDraft = null;
        E.showToast(`盤點調整完成：${itemCode} ${qty > 0 ? '+' : ''}${qty}`, 'success');
        renderFieldPanel();
      } catch (err) { E.showToast('調整失敗：' + err.message, 'error'); }
    });
  }

  /* ==================== 2. 流水帳（分批顯示＋防抖搜尋＋作廢連動清零組件） ==================== */
  function renderLedgerPanel() {
    const mount = document.getElementById('console-ledger-mount');
    if (!mount) return;
    if (!S.auth.isAuthorized) {
      mount.innerHTML = `<div class="empty-state">請先登入。</div>`;
      return;
    }

    const chips = [
      { id: 'ALL', label: '全部' },
      { id: 'ACTIVE', label: '有效' },
      { id: 'TRANSFER', label: '調撥' },
      { id: 'ADJUST', label: '盤點' },
      { id: 'SCRAP', label: '報廢/重工' },
      { id: 'VOIDED', label: '已作廢' },
      { id: 'REVERSAL', label: '沖銷' }
    ];

    mount.innerHTML = `
      <div class="panel-header"><h2>📑 流水帳</h2></div>
      <div class="filter-bar">
        <input type="text" id="ledger-search-inp" class="input" value="${E.escapeHtml(CState.ledgerSearch)}" placeholder="🔍 搜單號 / 型號 / 批號 / PO" autocomplete="off" />
        <div class="chip-group" id="ledger-status-chips">
          ${chips.map(c => `<button type="button" class="chip ${CState.ledgerStatus === c.id ? 'active' : ''}" data-lstat="${c.id}">${c.label}</button>`).join('')}
        </div>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>日期 / 單號</th><th>類型 / 庫別</th><th>型號 / 批號</th><th class="num">良品</th><th class="num">報廢/重工</th><th>訂單 / 操作人</th><th>操作</th></tr></thead>
          <tbody id="ledger-tbody"></tbody>
        </table>
      </div>`;

    const searchInp = mount.querySelector('#ledger-search-inp');
    const debouncedLedger = debounce(() => { CState.ledgerLimit = 80; renderLedgerRows(); }, 120);
    searchInp.addEventListener('input', () => { CState.ledgerSearch = searchInp.value; debouncedLedger(); });
    mount.querySelectorAll('[data-lstat]').forEach(btn => {
      btn.addEventListener('click', () => {
        CState.ledgerStatus = btn.dataset.lstat;
        CState.ledgerLimit = 80;
        mount.querySelectorAll('[data-lstat]').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        renderLedgerRows();
      });
    });

    renderLedgerRows();
  }

  function renderLedgerRows() {
    const tbody = document.getElementById('ledger-tbody');
    if (!tbody) return;
    const kw = CState.ledgerSearch.trim();
    const st = CState.ledgerStatus;

    const list = Object.values(S.transactions || {})
      .filter(tx => {
        if (!tx) return false;
        if (st === 'ACTIVE' && tx.status !== 'ACTIVE') return false;
        if (st === 'VOIDED' && tx.status !== 'VOIDED') return false;
        if (st === 'REVERSAL' && tx.txType !== 'REVERSAL') return false;
        if (st === 'TRANSFER' && tx.txType !== 'TRANSFER') return false;
        if (st === 'ADJUST' && (tx.txType !== 'ADJUST' || tx.subType === 'SCRAP')) return false;
        if (st === 'SCRAP' && !((Number(tx.scrapQty) || 0) > 0 || (Number(tx.reworkQty) || 0) > 0 || tx.subType === 'SCRAP')) return false;
        if (kw) {
          const it = S.items && S.items[tx.itemCode];
          const hay = [tx.txId, tx.txDate, tx.txType, tx.itemCode, it && it.drawingNo, it && it.partNo, tx.lotNo, tx.poNumber, tx.invoiceNo, tx.operatorAlias, tx.scrapReason].join(' ');
          if (!matchMultiKeywords(hay, kw)) return false;
        }
        return true;
      })
      .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));

    if (list.length === 0) {
      tbody.innerHTML = `<tr><td colspan="7" class="empty-state">無紀錄。</td></tr>`;
      return;
    }

    const typeLabel = { INBOUND: '📥 進貨', TRANSFER: '🔄 調撥', WORKLOG: '⚙️ 報工', OUTBOUND: '🚚 出貨', ADJUST: '⚖️ 盤點', REVERSAL: '↩️ 沖銷' };
    const limit = CState.ledgerLimit || 80;
    const slice = list.slice(0, limit);
    const moreRow = list.length > limit
      ? `<tr class="load-more-row"><td colspan="7"><button type="button" class="btn btn-outline btn-sm" id="btn-ledger-more">更多（+${list.length - limit}）</button></td></tr>`
      : '';

    tbody.innerHTML = slice.map(tx => {
      const trCls = tx.status === 'VOIDED' ? 'tx-voided' : (tx.txType === 'REVERSAL' ? 'tx-reversal' : '');
      const canVoid = tx.status === 'ACTIVE' && tx.txType !== 'REVERSAL';
      const orderTag = formatOrderTag(tx);
      const isScrapTx = tx.txType === 'ADJUST' && tx.subType === 'SCRAP';
      return `
        <tr class="${trCls}">
          <td><strong>${E.escapeHtml(tx.txDate || '--')}</strong><div class="muted" style="font-size:0.75rem;">${E.escapeHtml(tx.txId)}</div></td>
          <td><strong>${isScrapTx ? '🗑️ 報廢' : (typeLabel[tx.txType] || tx.txType)}</strong><div class="muted" style="font-size:0.76rem;">${formatLocationFlow(tx)}</div></td>
          <td><strong>${E.escapeHtml(tx.itemCode)}</strong><div class="muted" style="font-size:0.78rem;">批號：${E.escapeHtml(tx.lotNo || '--')}${tx.scrapReason ? `｜${E.escapeHtml(tx.scrapReason)}` : ''}</div></td>
          <td class="num"><strong>${E.roundQty(Number(tx.goodQty) || 0)}</strong></td>
          <td class="num">${E.roundQty(Number(tx.scrapQty) || 0)} / ${E.roundQty(Number(tx.reworkQty) || 0)}</td>
          <td>${orderTag ? `<div><span class="badge badge-blue">${E.escapeHtml(orderTag)}</span></div>` : ''}<div class="muted" style="font-size:0.78rem;">${E.escapeHtml(tx.operatorAlias || '--')}</div></td>
          <td>
            ${canVoid ? `
              <button type="button" class="btn btn-outline btn-sm" data-void-tx="${E.escapeHtml(tx.txId)}" data-reopen="0">作廢</button>
              <button type="button" class="btn btn-outline btn-sm" data-void-tx="${E.escapeHtml(tx.txId)}" data-reopen="1">更正重開</button>` : `<span class="muted">${tx.status === 'VOIDED' ? '已作廢' : '沖銷單'}</span>`}
          </td>
        </tr>`;
    }).join('') + moreRow;

    tbody.querySelectorAll('[data-void-tx]').forEach(btn => {
      btn.addEventListener('click', () => handleVoidTransaction(btn.dataset.voidTx, btn.dataset.reopen === '1'));
    });
    const moreBtn = tbody.querySelector('#btn-ledger-more');
    if (moreBtn) {
      moreBtn.addEventListener('click', () => {
        CState.ledgerLimit = limit + 100;
        renderLedgerRows();
      });
    }
  }

  async function handleVoidTransaction(txId, reopenAfter = false) {
    const orig = S.transactions && S.transactions[txId];
    if (!orig || orig.status !== 'ACTIVE' || orig.txType === 'REVERSAL') return;

    ensureIndexes();
    if (Idx.reversedTargetIds.has(txId)) {
      return E.showToast(`${txId} 已作廢過`, 'error');
    }

    const reason = await openReasonModal({
      title: `${reopenAfter ? '🔁 作廢並重開更正' : '↩️ 作廢沖銷單據'}：${txId}`,
      message: `將開沖銷單抵銷 ${orig.itemCode} (${orig.goodQty})。`,
      placeholder: '請輸入原因',
      confirmText: reopenAfter ? '作廢並重開' : '確認作廢'
    });
    if (!reason) return;

    const ts = serverNow(), revId = genId('REV'), logId = genId('LOG'), qId = genId('Q');
    const revTx = {
      txId: revId, txType: 'REVERSAL', reversalOfType: orig.txType, reversalOfTxId: txId,
      transferDir: orig.transferDir || '', location: orig.location || 'FLOOR', isFinalStep: Boolean(orig.isFinalStep),
      status: 'ACTIVE', txDate: localTodayStr(0), itemCode: orig.itemCode,
      goodQty: E.roundQty(-(Number(orig.goodQty) || 0)),
      scrapQty: E.roundQty(-(Number(orig.scrapQty) || 0)),
      reworkQty: E.roundQty(-(Number(orig.reworkQty) || 0)),
      lotNo: orig.lotNo || '',
      consumedLots: (orig.consumedLots || []).map(c => ({ itemCode: c.itemCode, lotNo: c.lotNo, qty: E.roundQty(-(Number(c.qty) || 0)) })),
      operatorAlias: S.auth.alias, createdAt: ts
    };
    const audit = {
      logId, action: 'TX_VOID', refTxId: txId, operatorEmail: S.auth.email, operatorAlias: S.auth.alias,
      customerOrTarget: revId, reason, serverTime: ts
    };
    const updates = {
      [`public_view/transactions/${txId}/status`]: 'VOIDED',
      [`public_view/transactions/${txId}/voidedBy`]: S.auth.alias,
      [`public_view/transactions/${txId}/voidReason`]: reason,
      [`public_view/transactions/${revId}`]: revTx,
      [`private_console/audit_logs/${logId}`]: audit,
      [`private_console/sync_queue/${qId}`]: { ...audit, tx: revTx },
      'private_console/sync_flags/mirrorDirty': true
    };

    if (orig.txType === 'WORKLOG') {
      Object.entries(S.schedules || {}).forEach(([sid, sc]) => {
        if (!sc || !Array.isArray(sc.materialBreakdown)) return;
        let touched = false;
        const nextMb = sc.materialBreakdown.map(r => {
          if (!r || !Array.isArray(r.components)) return r;
          if (!r.components.some(c => c && c.deductedTxId === txId)) return r;
          touched = true;
          return {
            ...r,
            components: r.components.map(c => {
              if (!c || c.deductedTxId !== txId) return c;
              const copy = { ...c };
              delete copy.deductedTxId;
              return copy;
            })
          };
        });
        if (touched) updates[`public_view/schedules/${sid}/materialBreakdown`] = nextMb;
      });
    }

    if (orig.txType === 'OUTBOUND' && orig.schedId && S.schedules && S.schedules[orig.schedId]) {
      const sc = S.schedules[orig.schedId];
      const nextShip = E.roundQty(Math.max(0, (Number(sc.shippedQty) || 0) - (Number(orig.goodQty) || 0)));
      updates[`public_view/schedules/${sc.schedId}/shippedQty`] = nextShip;
      if (nextShip < (Number(sc.qty) || 0) - 0.0001 && (sc.status === 'CLOSED' || sc.status === 'AUTO_CLOSED')) {
        updates[`public_view/schedules/${sc.schedId}/status`] = 'OPEN';
        updates[`public_view/schedules/${sc.schedId}/closeType`] = null;
        updates[`public_view/schedules/${sc.schedId}/closedAt`] = null;
        updates[`public_view/schedules/${sc.schedId}/closedReason`] = null;
        updates[`public_view/schedules/${sc.schedId}/reopenedAt`] = ts;
        updates[`public_view/schedules/${sc.schedId}/reopenedReason`] = `出貨單 ${txId} 作廢重開`;
        if (!sc.manualOverride) {
          updates[`public_view/schedules/${sc.schedId}/materialBreakdown`] = null;
          updates[`public_view/schedules/${sc.schedId}/fgUsedSnapshot`] = null;
          updates[`public_view/schedules/${sc.schedId}/needProduceSnapshot`] = null;
          updates[`public_view/schedules/${sc.schedId}/snapshotSource`] = null;
        }
      }
    }

    try {
      await commitMultiPath(updates);
      E.showToast(`已完成紅字沖銷（${revId}）`, 'success');
      if (reopenAfter) {
        const nextMode = (orig.txType === 'ADJUST' && orig.subType === 'SCRAP') ? 'SCRAP' : orig.txType;
        CState.replacesTxId = txId;
        CState.fieldType = nextMode;
        CState.reopenDraft = {
          mode: nextMode,
          txDate: orig.txDate || localTodayStr(0),
          location: orig.location || 'FLOOR',
          transferDir: orig.transferDir || 'WH_TO_FLOOR',
          itemCode: orig.itemCode || '',
          lotNo: orig.lotNo || '',
          qty: nextMode === 'SCRAP' ? Math.abs(Number(orig.scrapQty || orig.goodQty) || 1) : (Number(orig.goodQty) || 0),
          goodQty: Number(orig.goodQty) || 0,
          scrapQty: Number(orig.scrapQty) || 0,
          reworkQty: Number(orig.reworkQty) || 0,
          schedId: orig.schedId || '',
          invoiceNo: orig.invoiceNo || '',
          reason: orig.scrapReason || ''
        };
        switchTabSafe('field');
      } else {
        renderLedgerPanel();
      }
    } catch (err) { E.showToast('作廢失敗：' + err.message, 'error'); }
  }

  /* ==================== 3. 製程 BOM 積木編輯器與卡片管理列（安全防迴圈） ==================== */
  function createEmptyBomDraft(itemCode = '') {
    const existing = itemCode && S.boms && S.boms[itemCode];
    if (existing && Array.isArray(existing.steps) && existing.steps.length > 0) {
      return {
        itemCode,
        note: existing.note || '',
        steps: existing.steps
          .slice()
          .sort((a, b) => (a.seq || 0) - (b.seq || 0))
          .map((st, idx) => ({
            seq: idx + 1,
            stepName: st.stepName || st.name || `第 ${idx + 1} 站`,
            scrapRate: Number(st.scrapRate) || 0,
            inputs: (st.inputs || []).map(inp => ({
              itemCode: inp.itemCode || '',
              qtyPerUnit: Number(inp.qtyPerUnit) || 1
            }))
          }))
      };
    }
    return {
      itemCode: itemCode || '',
      note: '',
      steps: [{ seq: 1, stepName: '組裝 / 加工', scrapRate: 0, inputs: [{ itemCode: '', qtyPerUnit: 1 }] }]
    };
  }

  function renderBomConsole() {
    const mount = document.getElementById('console-bom-mount');
    if (!mount) return;
    const isAdmin = S.auth.isAuthorized && S.auth.role === 'admin';
    mount.classList.toggle('hidden', !isAdmin);
    if (!isAdmin) {
      mount.innerHTML = '';
      decoratePublicBomCards();
      return;
    }

    const allCodes = Object.keys(S.items || {}).filter(c => S.items[c] && !S.items[c].archived).sort();
    const pickOpts = allCodes.map(c => {
      const hasBom = Boolean(S.boms && S.boms[c] && S.boms[c].steps && S.boms[c].steps.length);
      const it = S.items[c];
      const namePart = (it.name && it.name !== c) ? ` — ${it.name}` : '';
      return `<option value="${E.escapeHtml(c)}" ${c === CState.selectedBomPickCode ? 'selected' : ''}>${E.escapeHtml(c + namePart)} (${hasBom ? '已建BOM' : '尚未建檔'})</option>`;
    }).join('');

    mount.innerHTML = `
      <div class="card bom-studio">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap;">
          <div>
            <h3 style="margin:0;">🧩 BOM 編輯</h3>
            <div class="muted" style="font-size:0.82rem;">設定各站用料</div>
          </div>
          <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
            <div style="min-width:230px;"><select id="bom-pick-code" class="input">${pickOpts}</select></div>
            <button type="button" class="btn btn-primary btn-sm" id="btn-bom-open-edit">✏️ 編輯 BOM</button>
            ${CState.bomEditorOpen ? `<button type="button" class="btn btn-outline btn-sm" id="btn-bom-close-edit">收合</button>` : ''}
          </div>
        </div>
        <div id="bom-editor-body" class="${CState.bomEditorOpen ? '' : 'hidden'}"></div>
      </div>`;

    const pickSel = mount.querySelector('#bom-pick-code');
    if (pickSel && !CState.selectedBomPickCode && allCodes.length) CState.selectedBomPickCode = allCodes[0];
    if (pickSel && selectHasValue(pickSel, CState.selectedBomPickCode)) pickSel.value = CState.selectedBomPickCode;
    if (pickSel) pickSel.addEventListener('change', () => { CState.selectedBomPickCode = pickSel.value; });

    mount.querySelector('#btn-bom-open-edit').addEventListener('click', () => {
      const code = pickSel ? pickSel.value : '';
      if (!code) return E.showToast('請先選型號', 'error');
      CState.selectedBomPickCode = code;
      CState.bomDraft = createEmptyBomDraft(code);
      CState.bomEditorOpen = true;
      renderBomConsole();
    });

    const closeBtn = mount.querySelector('#btn-bom-close-edit');
    if (closeBtn) {
      closeBtn.addEventListener('click', () => {
        CState.bomEditorOpen = false;
        CState.bomDraft = null;
        renderBomConsole();
      });
    }

    if (CState.bomEditorOpen && CState.bomDraft) {
      renderBomEditorBody(mount.querySelector('#bom-editor-body'));
    }

    scanAndEnhanceAllControls(mount);
    decoratePublicBomCards();
  }

  function renderBomEditorBody(box) {
    if (!box || !CState.bomDraft) return;
    const draft = CState.bomDraft;
    const itemOpts = `<option value="">-- 選原料 --</option>` + buildItemOptionsHtml(null, '', 'TYPE');

    const stepsHtml = draft.steps.map((st, sIdx) => `
      <div class="step-editor-card" data-sidx="${sIdx}">
        <div class="step-editor-top">
          <strong>第 ${sIdx + 1} 站${sIdx === draft.steps.length - 1 ? '（末站）' : ''}</strong>
          <div style="display:flex; gap:6px;">
            <button type="button" class="btn btn-outline btn-sm btn-bom-add-inp" data-sidx="${sIdx}">＋ 加原料</button>
            ${draft.steps.length > 1 ? `<button type="button" class="btn btn-danger btn-sm btn-bom-del-step" data-sidx="${sIdx}">刪除此站</button>` : ''}
          </div>
        </div>
        <div class="form-row-2">
          <div><label>站別名稱</label><input type="text" class="input bom-step-name" data-sidx="${sIdx}" value="${E.escapeHtml(st.stepName)}" placeholder="如：組裝、精修、包裝" /></div>
          <div><label>不良率 (%)</label><input type="number" class="input bom-step-scrap" data-sidx="${sIdx}" min="0" max="90" step="0.1" value="${st.scrapRate}" /></div>
        </div>
        <div class="bom-inps-list">
          ${(st.inputs || []).map((inp, iIdx) => `
            <div class="bom-inp-row">
              <select class="input bom-inp-code" data-sidx="${sIdx}" data-iidx="${iIdx}">${itemOpts}</select>
              <input type="number" class="input bom-inp-qty" data-sidx="${sIdx}" data-iidx="${iIdx}" min="0.0001" step="0.0001" value="${inp.qtyPerUnit}" placeholder="單位用量" />
              <button type="button" class="btn btn-outline btn-sm btn-bom-del-inp" data-sidx="${sIdx}" data-iidx="${iIdx}">✕</button>
            </div>`).join('')}
        </div>
      </div>`).join('');

    const previewHtml = draft.steps.map((st, idx) => `
      <div class="preview-tree-item">
        <strong>Step ${idx + 1}：${E.escapeHtml(st.stepName || '未命名')}</strong>
        ${st.scrapRate > 0 ? `<span class="badge badge-yellow">損耗 ${st.scrapRate}%</span>` : ''}
        <div style="margin-top:4px;">
          ${(st.inputs || []).filter(x => x.itemCode).map(x => `<div>└ <code>${E.escapeHtml(x.itemCode)}</code> × <strong>${x.qtyPerUnit}</strong></div>`).join('') || '<span class="muted">（無額外領料）</span>'}
        </div>
      </div>`).join('');

    box.innerHTML = `
      <div class="bom-studio-grid">
        <div>
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
            <strong>正在編輯：<span class="badge badge-blue" style="font-size:0.9rem;">${E.escapeHtml(draft.itemCode)}</span></strong>
            <button type="button" class="btn btn-outline btn-sm" id="btn-bom-add-step">＋ 加站別</button>
          </div>
          ${stepsHtml}
          <div class="form-row">
            <label>BOM 備註（選填）</label>
            <input type="text" id="bom-draft-note" class="input" value="${E.escapeHtml(draft.note || '')}" placeholder="如：標準組裝規格" />
          </div>
          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            <button type="button" class="btn btn-primary" id="btn-bom-save">💾 儲存 BOM</button>
            ${S.boms && S.boms[draft.itemCode] ? `<button type="button" class="btn btn-danger" id="btn-bom-delete">🗑️ 刪除</button>` : ''}
          </div>
        </div>
        <div>
          <div class="bom-preview-box">
            <h4 style="margin:0 0 8px;">🌲 展開預覽：${E.escapeHtml(draft.itemCode)}</h4>
            ${previewHtml}
          </div>
        </div>
      </div>`;

    box.querySelectorAll('.bom-inp-code').forEach(sel => {
      const sIdx = Number(sel.dataset.sidx), iIdx = Number(sel.dataset.iidx);
      const val = draft.steps[sIdx] && draft.steps[sIdx].inputs[iIdx] ? draft.steps[sIdx].inputs[iIdx].itemCode : '';
      if (val && selectHasValue(sel, val)) sel.value = val;
      sel.addEventListener('change', () => {
        draft.steps[sIdx].inputs[iIdx].itemCode = sel.value;
        renderBomEditorBody(box);
      });
    });

    box.querySelectorAll('.bom-step-name').forEach(inp => {
      inp.addEventListener('input', () => { draft.steps[Number(inp.dataset.sidx)].stepName = inp.value; });
    });
    box.querySelectorAll('.bom-step-scrap').forEach(inp => {
      inp.addEventListener('change', () => { draft.steps[Number(inp.dataset.sidx)].scrapRate = parseNumOrExpr(inp.value, 0); });
    });
    box.querySelectorAll('.bom-inp-qty').forEach(inp => {
      inp.addEventListener('change', () => {
        draft.steps[Number(inp.dataset.sidx)].inputs[Number(inp.dataset.iidx)].qtyPerUnit = parseNumOrExpr(inp.value, 1);
      });
    });
    box.querySelector('#bom-draft-note').addEventListener('input', e => { draft.note = e.target.value; });

    box.querySelector('#btn-bom-add-step').addEventListener('click', () => {
      draft.steps.push({ seq: draft.steps.length + 1, stepName: `第 ${draft.steps.length + 1} 站`, scrapRate: 0, inputs: [] });
      renderBomEditorBody(box);
    });
    box.querySelectorAll('.btn-bom-del-step').forEach(btn => {
      btn.addEventListener('click', () => {
        draft.steps.splice(Number(btn.dataset.sidx), 1);
        renderBomEditorBody(box);
      });
    });
    box.querySelectorAll('.btn-bom-add-inp').forEach(btn => {
      btn.addEventListener('click', () => {
        draft.steps[Number(btn.dataset.sidx)].inputs.push({ itemCode: '', qtyPerUnit: 1 });
        renderBomEditorBody(box);
      });
    });
    box.querySelectorAll('.btn-bom-del-inp').forEach(btn => {
      btn.addEventListener('click', () => {
        draft.steps[Number(btn.dataset.sidx)].inputs.splice(Number(btn.dataset.iidx), 1);
        renderBomEditorBody(box);
      });
    });

    box.querySelector('#btn-bom-save').addEventListener('click', async () => {
      if (!resolveAllCalcInputs(box)) return;
      const cleanSteps = draft.steps.map((st, idx) => ({
        seq: idx + 1,
        stepName: String(st.stepName || `第 ${idx + 1} 站`).trim(),
        scrapRate: E.roundQty(Math.max(0, Number(st.scrapRate) || 0)),
        inputs: (st.inputs || [])
          .filter(x => x.itemCode && Number(x.qtyPerUnit) > 0)
          .map(x => ({ itemCode: x.itemCode, qtyPerUnit: E.roundQty(Number(x.qtyPerUnit)) }))
      }));

      if (cleanSteps.some(st => st.inputs.some(x => x.itemCode === draft.itemCode))) {
        return E.showToast('原料不能設成成品自己', 'error');
      }

      const ts = serverNow(), logId = genId('LOGB'), qId = genId('QB');
      const bomRec = { itemCode: draft.itemCode, note: draft.note || '', steps: cleanSteps, updatedAt: ts };
      const audit = { logId, action: 'BOM_UPSERT', refTxId: draft.itemCode, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason: `更新製程 BOM（${cleanSteps.length} 站）`, serverTime: ts };
      try {
        await commitMultiPath({
          [`public_view/boms/${draft.itemCode}`]: bomRec,
          [`private_console/audit_logs/${logId}`]: audit,
          [`private_console/sync_queue/${qId}`]: audit,
          'private_console/sync_flags/mirrorDirty': true
        });
        CState.bomEditorOpen = false;
        CState.bomDraft = null;
        E.showToast(`已儲存 ${draft.itemCode} 的製程 BOM`, 'success');
        renderBomConsole();
      } catch (err) { E.showToast('儲存失敗：' + err.message, 'error'); }
    });

    const delBtn = box.querySelector('#btn-bom-delete');
    if (delBtn) delBtn.addEventListener('click', () => handleDeleteBom(draft.itemCode));

    scanAndEnhanceAllControls(box);
  }

  async function handleDeleteBom(itemCode) {
    if (!confirm(`刪除 ${itemCode} 的 BOM？`)) return;
    const ts = serverNow(), logId = genId('LOGB'), qId = genId('QB');
    const audit = { logId, action: 'BOM_DELETE', refTxId: itemCode, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason: '刪除製程 BOM', serverTime: ts };
    try {
      await commitMultiPath({
        [`public_view/boms/${itemCode}`]: null,
        [`private_console/audit_logs/${logId}`]: audit,
        [`private_console/sync_queue/${qId}`]: audit,
        'private_console/sync_flags/mirrorDirty': true
      });
      if (CState.bomDraft && CState.bomDraft.itemCode === itemCode) {
        CState.bomEditorOpen = false;
        CState.bomDraft = null;
      }
      E.showToast(`已刪除 ${itemCode} 的 BOM`, 'success');
      renderBomConsole();
    } catch (err) { E.showToast('刪除失敗：' + err.message, 'error'); }
  }

  let isDecoratingBom = false;
  function decoratePublicBomCards() {
    const viewer = document.getElementById('public-bom-viewer');
    if (!viewer || isDecoratingBom) return;
    isDecoratingBom = true;
    if (CState.bomObserver) CState.bomObserver.disconnect();
    try {
      const isAdmin = S.auth.isAuthorized && S.auth.role === 'admin';
      viewer.querySelectorAll('.bom-card-admin-bar').forEach(el => el.remove());
      if (!isAdmin) return;

      const bomKeys = Object.keys(S.boms || {});
      viewer.querySelectorAll('.card, .bom-card').forEach(card => {
        const hEl = card.querySelector('h3, h4, strong');
        if (!hEl) return;
        const text = hEl.textContent.trim();
        const matched = bomKeys.find(k => text === k || text.startsWith(k + ' ') || text.startsWith(k + '—') || text.startsWith(k + ' —'));
        if (!matched) return;

        const bar = document.createElement('div');
        bar.className = 'bom-card-admin-bar';
        bar.innerHTML = `
          <button type="button" class="btn btn-outline btn-sm" data-ebom="${E.escapeHtml(matched)}">✏️ 編輯此 BOM</button>
          <button type="button" class="btn btn-danger btn-sm" data-dbom="${E.escapeHtml(matched)}">🗑️ 刪除</button>`;
        bar.querySelector('[data-ebom]').addEventListener('click', () => {
          CState.selectedBomPickCode = matched;
          CState.bomDraft = createEmptyBomDraft(matched);
          CState.bomEditorOpen = true;
          renderBomConsole();
          const studio = document.querySelector('.bom-studio');
          if (studio) studio.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
        bar.querySelector('[data-dbom]').addEventListener('click', () => handleDeleteBom(matched));
        card.appendChild(bar);
      });
    } finally {
      isDecoratingBom = false;
      if (CState.bomObserver && viewer) CState.bomObserver.observe(viewer, { childList: true });
    }
  }

  function startBomCardObserver() {
    const viewer = document.getElementById('public-bom-viewer');
    if (!viewer || CState.bomObserver) return;
    CState.bomObserver = new MutationObserver(() => {
      if (!isDecoratingBom) decoratePublicBomCards();
    });
    CState.bomObserver.observe(viewer, { childList: true });
  }

  /* ==================== 4. 主控台管理（高速快取健檢＋一鍵修復中心） ==================== */
  function collectAccountHealthIssues() {
    ensureIndexes();
    if (Idx.healthCache && Idx.healthCacheVersion === Idx.version) return Idx.healthCache;

    const txs = S.transactions || {};
    const scheds = S.schedules || {};
    const items = S.items || {};

    // 1. 作廢漏沖銷（利用 Idx.reversedTargetIds O(1) 比對）
    const unreversedVoids = Object.values(txs)
      .filter(tx => tx && tx.status === 'VOIDED' && tx.txType !== 'REVERSAL' && !Idx.reversedTargetIds.has(tx.txId))
      .sort((a, b) => String(b.txDate || '').localeCompare(String(a.txDate || '')));

    // 2. 已結案未扣庫存 & 手動零組件未扣帳
    const closedUndeducted = [];
    const pendingCompRows = [];
    const schedCountByItem = {};

    Object.values(scheds).forEach(sc => {
      if (!sc) return;
      if (sc.itemCode) schedCountByItem[sc.itemCode] = (schedCountByItem[sc.itemCode] || 0) + 1;
      const st = String(sc.status || 'OPEN').toUpperCase();
      if (st !== 'CLOSED' && st !== 'AUTO_CLOSED') return;

      const code = sc.itemCode;
      const qty = E.roundQty(Number(sc.qty) || 0);
      const outQ = getOutboundQtyForSched(sc.schedId);
      const missingQ = E.roundQty(Math.max(0, qty - outQ));

      if (!sc.deductExempt && sc.source !== 'HIST_MANUAL' && sc.closeType !== 'OPOR_CANCELLED' && missingQ > 0.0001) {
        const nonExcelWh = E.roundQty(
          getAvailableLotsForItem(code, 'WH')
            .filter(l => l.qty > 0.0001 && !isWhExcelSyncedLot(code, l.lotNo))
            .reduce((acc, l) => acc + l.qty, 0)
        );
        const flPos = E.roundQty(Math.max(0, (S.computed.stock && S.computed.stock[code]) || 0));
        if (nonExcelWh > 0.0001 || flPos > 0.0001) {
          closedUndeducted.push({ sc, missingQ, nonExcelWh, flPos });
        }
      }

      if (Array.isArray(sc.materialBreakdown)) {
        sc.materialBreakdown.forEach((r, rIdx) => {
          if (!r || !Array.isArray(r.components)) return;
          const pending = r.components.filter(c => c && c.itemCode && Number(c.qty) > 0.0001 && !isComponentDeductedActive(c));
          if (pending.length > 0) {
            pendingCompRows.push({ sc, rowIdx: rIdx, row: r, pendingCount: pending.length });
          }
        });
      }
    });

    // 3. 負數批號清單（O(N) 直接讀索引）
    const negLots = [];
    const scanNegIdx = (idxMap, loc) => {
      idxMap.forEach((arr, code) => {
        let posSum = 0, posCount = 0;
        const negs = [];
        for (let i = 0; i < arr.length; i++) {
          if (arr[i].qty > 0.0001) { posSum = E.roundQty(posSum + arr[i].qty); posCount++; }
          else if (arr[i].qty < -0.0001) negs.push(arr[i]);
        }
        for (let i = 0; i < negs.length; i++) {
          negLots.push({ loc, code, lotNo: negs[i].lotNo, qty: negs[i].qty, posSum, posCount });
        }
      });
    };
    scanNegIdx(Idx.whLotsByItem, 'WH');
    scanNegIdx(Idx.flLotsByItem, 'FLOOR');

    // 4. 拼字相近疑似錯號（依數字簽章分桶，複雜度由 O(N^2) 降至接近 O(N)）
    const bucketsByNum = new Map();
    Object.keys(items).forEach(c => {
      if (!items[c] || items[c].archived) return;
      const numKey = (String(c).match(/\d+/g) || []).join(',');
      let b = bucketsByNum.get(numKey);
      if (!b) { b = []; bucketsByNum.set(numKey, b); }
      b.push(c);
    });

    const txCountByItem = {};
    Object.values(txs).forEach(t => {
      if (t && t.status === 'ACTIVE' && t.itemCode) txCountByItem[t.itemCode] = (txCountByItem[t.itemCode] || 0) + 1;
    });

    const typoPairs = [];
    bucketsByNum.forEach(group => {
      if (group.length < 2) return;
      group.sort();
      for (let i = 0; i < group.length; i++) {
        for (let j = i + 1; j < group.length; j++) {
          if (isLikelyTypoPair(group[i], group[j])) {
            const score = (c) => (S.boms && S.boms[c] ? 20 : 0) + (items[c] && items[c].whManagedByExcel ? 15 : 0) + (txCountByItem[c] || 0) + (schedCountByItem[c] || 0) * 3;
            const sA = score(group[i]), sB = score(group[j]);
            const [wrongCode, targetCode] = sA <= sB ? [group[i], group[j]] : [group[j], group[i]];
            typoPairs.push({ wrongCode, targetCode, scoreWrong: Math.min(sA, sB), scoreTarget: Math.max(sA, sB) });
          }
        }
      }
    });

    const totalAlertCount = unreversedVoids.length + closedUndeducted.length + negLots.length + typoPairs.length;
    const res = { unreversedVoids, closedUndeducted, negLots, typoPairs, pendingCompRows, totalAlertCount };
    Idx.healthCache = res;
    Idx.healthCacheVersion = Idx.version;
    return res;
  }

  function renderAdminPanel() {
    const mount = document.getElementById('console-admin-mount');
    if (!mount) return;
    if (!S.auth.isAuthorized || S.auth.role !== 'admin') {
      mount.innerHTML = `<div class="empty-state">僅限管理員。</div>`;
      return;
    }

    const health = collectAccountHealthIssues();
    const tabs = [
      { id: 'schedules', label: '📅 出貨排程' },
      { id: 'health', label: '🩺 帳務健檢', badge: health.totalAlertCount },
      { id: 'history', label: '📜 舊單建檔' },
      { id: 'items', label: '📦 料號主檔' },
      { id: 'whitelist', label: '🔐 權限管理' },
      { id: 'audit', label: '🕵️ 操作履歷' }
    ];

    mount.innerHTML = `
      <div class="panel-header"><h2>🛡️ 主控台</h2></div>
      <div class="subtab-bar">
        ${tabs.map(t => `<button type="button" class="subtab-btn ${CState.adminSubTab === t.id ? 'active' : ''}" data-asub="${t.id}">${t.label}${t.badge > 0 ? `<span class="subtab-badge">${t.badge}</span>` : ''}</button>`).join('')}
      </div>
      <div id="admin-sub-body"></div>`;

    mount.querySelectorAll('[data-asub]').forEach(btn => {
      btn.addEventListener('click', () => {
        CState.adminSubTab = btn.dataset.asub;
        renderAdminPanel();
      });
    });

    const box = mount.querySelector('#admin-sub-body');
    if (CState.adminSubTab === 'schedules') renderAdminSchedules(box);
    else if (CState.adminSubTab === 'health') renderAdminHealth(box, health);
    else if (CState.adminSubTab === 'history') renderAdminHistory(box);
    else if (CState.adminSubTab === 'items') renderAdminItems(box);
    else if (CState.adminSubTab === 'whitelist') renderAdminWhitelist(box);
    else renderAdminAudit(box);
  }

  /* ---------- 4.1 帳務健檢與一鍵修復 ---------- */
  async function handleFixUnreversedVoid(txId, mode) {
    const orig = S.transactions && S.transactions[txId];
    if (!orig) return E.showToast('找不到該筆流水帳', 'error');

    const ts = serverNow(), logId = genId('LOGFX'), qId = genId('QFX');
    const updates = { 'private_console/sync_flags/mirrorDirty': true };

    if (mode === 'REVERSE') {
      const ok = confirm(`幫 ${txId}（${orig.itemCode}: ${orig.goodQty}）補開沖銷單？`);
      if (!ok) return;
      const revId = genId('REV');
      const revTx = {
        txId: revId, txType: 'REVERSAL', reversalOfType: orig.txType, reversalOfTxId: txId,
        transferDir: orig.transferDir || '', location: orig.location || 'FLOOR', isFinalStep: Boolean(orig.isFinalStep),
        status: 'ACTIVE', txDate: localTodayStr(0), itemCode: orig.itemCode,
        goodQty: E.roundQty(-(Number(orig.goodQty) || 0)),
        scrapQty: E.roundQty(-(Number(orig.scrapQty) || 0)),
        reworkQty: E.roundQty(-(Number(orig.reworkQty) || 0)),
        lotNo: orig.lotNo || '',
        consumedLots: (orig.consumedLots || []).map(c => ({ itemCode: c.itemCode, lotNo: c.lotNo, qty: E.roundQty(-(Number(c.qty) || 0)) })),
        source: 'HEALTH_FIX_REVERSAL', operatorAlias: S.auth.alias, createdAt: ts
      };
      const audit = { logId, action: 'HEALTH_FIX_VOID', refTxId: txId, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: revId, reason: `補建缺漏紅字沖銷單（${orig.itemCode}）`, serverTime: ts };
      updates[`public_view/transactions/${revId}`] = revTx;
      updates[`private_console/audit_logs/${logId}`] = audit;
      updates[`private_console/sync_queue/${qId}`] = { ...audit, tx: revTx };
    } else {
      const ok = confirm(`將 ${txId} 恢復為有效單？`);
      if (!ok) return;
      const audit = { logId, action: 'HEALTH_RESTORE_TX', refTxId: txId, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: orig.itemCode, reason: `將缺沖銷之作廢單恢復為有效單`, serverTime: ts };
      updates[`public_view/transactions/${txId}/status`] = 'ACTIVE';
      updates[`public_view/transactions/${txId}/voidedBy`] = null;
      updates[`public_view/transactions/${txId}/voidReason`] = null;
      updates[`private_console/audit_logs/${logId}`] = audit;
      updates[`private_console/sync_queue/${qId}`] = audit;
    }

    try {
      await commitMultiPath(updates);
      E.showToast(`已修復作廢單異常：${txId}`, 'success');
      renderAdminPanel();
    } catch (err) { E.showToast('修復失敗：' + err.message, 'error'); }
  }

  async function handleFixNegativeLot(loc, itemCode, negLotNo, negQty, mode) {
    const need = E.roundQty(Math.abs(Number(negQty) || 0));
    if (need <= 0.0001) return;
    const locTxt = loc === 'WH' ? '🏬庫房' : '🏭現場';
    const ts = serverNow();
    const today = localTodayStr(0);
    const updates = { 'private_console/sync_flags/mirrorDirty': true };

    if (mode === 'OFFSET') {
      const posLots = getAvailableLotsForItem(itemCode, loc).filter(l => l.qty > 0.0001 && l.lotNo !== negLotNo);
      let rem = need;
      const donors = [];
      for (const l of posLots) {
        if (rem <= 0.0001) break;
        const take = E.roundQty(Math.min(l.qty, rem));
        donors.push({ lotNo: l.lotNo, take });
        rem = E.roundQty(rem - take);
      }
      const totalMoved = E.roundQty(need - rem);
      if (totalMoved <= 0.0001) {
        return E.showToast(`${locTxt}無正批，請用「盤點補平」`, 'error');
      }
      const donorLines = donors.map(d => `• 從正批號 [${d.lotNo}] 移出：-${d.take}`).join('\n');
      const ok = confirm(
        `正批對沖（總量不變）？\n${donorLines}\n• 補入 [${negLotNo}]：+${totalMoved}` +
        (rem > 0.0001 ? `\n（剩 -${rem}）` : `\n（歸零）`)
      );
      if (!ok) return;

      donors.forEach((d, idx) => {
        const tid = `${genId('ADJF')}-D${idx + 1}`;
        const lid = genId('LOG');
        const qid = genId('Q');
        const tx = {
          txId: tid, txType: 'ADJUST', location: loc, status: 'ACTIVE', txDate: today,
          itemCode, goodQty: E.roundQty(-d.take), scrapQty: 0, reworkQty: 0, lotNo: d.lotNo,
          consumedLots: [], source: 'HEALTH_LOT_OFFSET', operatorAlias: S.auth.alias, createdAt: ts
        };
        const audit = { logId: lid, action: 'TX_CREATE', refTxId: tid, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: `${locTxt}批號對沖`, reason: `移轉對沖負批號 ${negLotNo}`, serverTime: ts };
        updates[`public_view/transactions/${tid}`] = tx;
        updates[`private_console/audit_logs/${lid}`] = audit;
        updates[`private_console/sync_queue/${qid}`] = { ...audit, tx };
      });

      const addId = `${genId('ADJF')}-P`;
      const addLid = genId('LOG');
      const addQid = genId('Q');
      const addTx = {
        txId: addId, txType: 'ADJUST', location: loc, status: 'ACTIVE', txDate: today,
        itemCode, goodQty: totalMoved, scrapQty: 0, reworkQty: 0, lotNo: negLotNo,
        consumedLots: [], source: 'HEALTH_LOT_OFFSET', operatorAlias: S.auth.alias, createdAt: ts
      };
      const addAudit = { logId: addLid, action: 'TX_CREATE', refTxId: addId, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: `${locTxt}批號對沖`, reason: `由正批號移入對沖歸零（原負數 -${need}）`, serverTime: ts };
      updates[`public_view/transactions/${addId}`] = addTx;
      updates[`private_console/audit_logs/${addLid}`] = addAudit;
      updates[`private_console/sync_queue/${addQid}`] = { ...addAudit, tx: addTx };
    } else {
      const ok = confirm(`把 ${itemCode} [${negLotNo}] 補平至 0？（總庫存 +${need}）`);
      if (!ok) return;
      const tid = genId('ADJF');
      const lid = genId('LOG');
      const qid = genId('Q');
      const tx = {
        txId: tid, txType: 'ADJUST', location: loc, status: 'ACTIVE', txDate: today,
        itemCode, goodQty: need, scrapQty: 0, reworkQty: 0, lotNo: negLotNo,
        consumedLots: [], source: 'HEALTH_LOT_ZERO', operatorAlias: S.auth.alias, createdAt: ts
      };
      const audit = { logId: lid, action: 'TX_CREATE', refTxId: tid, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: `${locTxt}負批盤點補平`, reason: `負數批號 ${negLotNo} 補平歸零`, serverTime: ts };
      updates[`public_view/transactions/${tid}`] = tx;
      updates[`private_console/audit_logs/${lid}`] = audit;
      updates[`private_console/sync_queue/${qid}`] = { ...audit, tx };
    }

    try {
      await commitMultiPath(updates);
      E.showToast(`已處理負數批號：${itemCode} [${negLotNo}]`, 'success');
      renderAdminPanel();
    } catch (err) { E.showToast('處理失敗：' + err.message, 'error'); }
  }

  async function handleMergeTypoItem(wrongCode, targetCode) {
    const itWrong = S.items && S.items[wrongCode];
    const itTarget = S.items && S.items[targetCode];
    if (!itWrong || !itTarget) return E.showToast('找不到來源或目標型號', 'error');

    const ok = confirm(
      `將 ${wrongCode} 合併至 ${targetCode} 並刪除舊號？\n（不同料號請按取消）`
    );
    if (!ok) return;

    const ts = serverNow();
    const updates = {
      [`public_view/items/${wrongCode}`]: null,
      'private_console/sync_flags/itemsDirty': true,
      'private_console/sync_flags/mirrorDirty': true
    };

    const addWhInit = E.roundQty(Number(itWrong.whInitialQty) || 0);
    const addFlInit = E.roundQty(Number(itWrong.initialQty) || 0);
    if (Math.abs(addWhInit) > 0.0001) {
      updates[`public_view/items/${targetCode}/whInitialQty`] = E.roundQty((Number(itTarget.whInitialQty) || 0) + addWhInit);
    }
    if (Math.abs(addFlInit) > 0.0001) {
      updates[`public_view/items/${targetCode}/initialQty`] = E.roundQty((Number(itTarget.initialQty) || 0) + addFlInit);
    }
    if (!itTarget.drawingNo && itWrong.drawingNo) updates[`public_view/items/${targetCode}/drawingNo`] = itWrong.drawingNo;
    if (!itTarget.partNo && itWrong.partNo) updates[`public_view/items/${targetCode}/partNo`] = itWrong.partNo;
    updates[`public_view/items/${targetCode}/updatedAt`] = ts;

    Object.entries(S.boms || {}).forEach(([bk, bom]) => {
      if (!bom) return;
      let changed = false;
      const nextSteps = (bom.steps || []).map(st => ({
        ...st,
        inputs: (st.inputs || []).map(inp => {
          if (inp.itemCode === wrongCode) { changed = true; return { ...inp, itemCode: targetCode }; }
          return inp;
        })
      }));
      if (bk === wrongCode) {
        if (!S.boms[targetCode]) updates[`public_view/boms/${targetCode}`] = { ...bom, itemCode: targetCode, steps: nextSteps, updatedAt: ts };
        updates[`public_view/boms/${wrongCode}`] = null;
      } else if (changed) {
        updates[`public_view/boms/${bk}/steps`] = nextSteps;
      }
    });

    Object.entries(S.schedules || {}).forEach(([sid, sc]) => {
      if (!sc) return;
      if (sc.itemCode === wrongCode) updates[`public_view/schedules/${sid}/itemCode`] = targetCode;
      if (Array.isArray(sc.materialBreakdown)) {
        let mbChanged = false;
        const nextMb = sc.materialBreakdown.map(r => {
          if (!r) return r;
          let rowChanged = r.itemCode === wrongCode;
          let nextComps = r.components;
          if (Array.isArray(r.components) && r.components.some(c => c && c.itemCode === wrongCode)) {
            rowChanged = true;
            nextComps = r.components.map(c => (c && c.itemCode === wrongCode) ? { ...c, itemCode: targetCode } : c);
          }
          if (rowChanged) {
            mbChanged = true;
            const copy = { ...r, itemCode: r.itemCode === wrongCode ? targetCode : r.itemCode };
            if (nextComps !== undefined) copy.components = nextComps;
            return copy;
          }
          return r;
        });
        if (mbChanged) updates[`public_view/schedules/${sid}/materialBreakdown`] = nextMb;
      }
    });

    Object.entries(S.transactions || {}).forEach(([tid, tx]) => {
      if (!tx) return;
      if (tx.itemCode === wrongCode) updates[`public_view/transactions/${tid}/itemCode`] = targetCode;
      if (Array.isArray(tx.consumedLots) && tx.consumedLots.some(c => c && c.itemCode === wrongCode)) {
        updates[`public_view/transactions/${tid}/consumedLots`] = tx.consumedLots.map(c => (c && c.itemCode === wrongCode) ? { ...c, itemCode: targetCode } : c);
      }
    });

    const logId = genId('LOGMG'), qId = genId('QMG');
    const audit = { logId, action: 'ITEM_MERGE', refTxId: `${wrongCode}->${targetCode}`, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: targetCode, reason: `合併拼字錯號：${wrongCode} ➔ ${targetCode}`, serverTime: ts };
    updates[`private_console/audit_logs/${logId}`] = audit;
    updates[`private_console/sync_queue/${qId}`] = audit;

    try {
      await commitMultiPath(updates);
      E.showToast(`已完成合併：${wrongCode} ➔ ${targetCode}`, 'success');
      renderAdminPanel();
    } catch (err) { E.showToast('合併失敗：' + err.message, 'error'); }
  }

  function renderAdminHealth(box, preHealth = null) {
    const h = preHealth || collectAccountHealthIssues();
    const kpiCls = (n, isErr) => n === 0 ? 'all-ok' : (isErr ? 'has-err' : 'has-warn');

    box.innerHTML = `
      <div class="health-summary-grid">
        <div class="health-kpi ${kpiCls(h.unreversedVoids.length, true)}"><div class="num">${h.unreversedVoids.length}</div><div class="lbl">🔴 作廢漏沖銷</div></div>
        <div class="health-kpi ${kpiCls(h.closedUndeducted.length, false)}"><div class="num">${h.closedUndeducted.length}</div><div class="lbl">🟡 結案未扣庫存</div></div>
        <div class="health-kpi ${kpiCls(h.negLots.length, false)}"><div class="num">${h.negLots.length}</div><div class="lbl">🟡 負數批號</div></div>
        <div class="health-kpi ${kpiCls(h.typoPairs.length, false)}"><div class="num">${h.typoPairs.length}</div><div class="lbl">🟡 疑似拼字錯號</div></div>
        <div class="health-kpi ${kpiCls(h.pendingCompRows.length, false)}"><div class="num">${h.pendingCompRows.length}</div><div class="lbl">🔵 零組件待扣帳</div></div>
      </div>

      ${h.totalAlertCount === 0 && h.pendingCompRows.length === 0 ? `<div class="card health-section-card sev-ok"><div class="ok-callout" style="margin:0;">✅ 帳務全部正常！</div></div>` : ''}

      <div class="card health-section-card ${h.unreversedVoids.length ? 'sev-high' : 'sev-ok'}">
        <h4 style="margin:0 0 8px;">1. 作廢漏沖銷（${h.unreversedVoids.length}）</h4>
        ${h.unreversedVoids.length === 0 ? `<div class="muted">✅ 正常</div>` : `
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>單號 / 日期</th><th>類型 / 庫別</th><th>型號 / 批號</th><th class="num">數量</th><th>一鍵修復</th></tr></thead>
              <tbody>
                ${h.unreversedVoids.map(tx => `
                  <tr>
                    <td><code>${E.escapeHtml(tx.txId)}</code><div class="muted">${E.escapeHtml(tx.txDate || '--')}</div></td>
                    <td>${E.escapeHtml(tx.txType)} / ${formatLocationFlow(tx)}</td>
                    <td><strong>${E.escapeHtml(tx.itemCode)}</strong><div class="muted">${E.escapeHtml(tx.lotNo || '--')}</div></td>
                    <td class="num"><strong>${E.roundQty(Number(tx.goodQty) || 0)}</strong></td>
                    <td style="white-space:nowrap;">
                      <button type="button" class="btn btn-danger btn-sm" data-hfix-void="${E.escapeHtml(tx.txId)}" data-hfix-mode="REVERSE">↩️ 補沖銷</button>
                      <button type="button" class="btn btn-outline btn-sm" data-hfix-void="${E.escapeHtml(tx.txId)}" data-hfix-mode="RESTORE">恢復有效單</button>
                    </td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>`}
      </div>

      <div class="card health-section-card ${h.closedUndeducted.length ? 'sev-warn' : 'sev-ok'}">
        <h4 style="margin:0 0 8px;">2. 結案未扣帳（${h.closedUndeducted.length}）</h4>
        ${h.closedUndeducted.length === 0 ? `<div class="muted">✅ 正常</div>` : `
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>PO#LINE / INV</th><th>出貨日</th><th>型號</th><th class="num">缺扣數量</th><th>現貨（庫房/現場）</th><th>一鍵修復</th></tr></thead>
              <tbody>
                ${h.closedUndeducted.map(({ sc, missingQ, nonExcelWh, flPos }) => `
                  <tr>
                    <td><strong>${E.escapeHtml(getOrderNo(sc))}${sc.poLine ? '#' + E.escapeHtml(sc.poLine) : ''}</strong>${sc.invoiceNo ? ` <span class="badge badge-blue">${E.escapeHtml(sc.invoiceNo)}</span>` : ''}</td>
                    <td>${E.escapeHtml(sc.dueDate || '--')}</td>
                    <td><strong>${E.escapeHtml(sc.itemCode)}</strong></td>
                    <td class="num"><strong>${missingQ}</strong></td>
                    <td>庫非Excel: <strong>${nonExcelWh}</strong> ／ 現場: <strong>${flPos}</strong></td>
                    <td style="white-space:nowrap;">
                      <button type="button" class="btn btn-danger btn-sm" data-hfix-deduct="${E.escapeHtml(sc.schedId)}" data-hfix-qty="${missingQ}">🚚 補扣(${missingQ})</button>
                      <button type="button" class="btn btn-outline btn-sm" data-hfix-exempt="${E.escapeHtml(sc.schedId)}">📌 免扣</button>
                      <button type="button" class="btn btn-outline btn-sm" data-hfix-open="${E.escapeHtml(sc.schedId)}">🔍</button>
                    </td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>`}
      </div>

      <div class="card health-section-card ${h.typoPairs.length ? 'sev-warn' : 'sev-ok'}">
        <h4 style="margin:0 0 8px;">3. 疑似錯號（${h.typoPairs.length}）</h4>
        ${h.typoPairs.length === 0 ? `<div class="muted">✅ 正常</div>` : `
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>疑似錯號</th><th>合併到</th><th>一鍵修復</th></tr></thead>
              <tbody>
                ${h.typoPairs.map(p => `
                  <tr>
                    <td><strong style="color:#991b1b;">${E.escapeHtml(p.wrongCode)}</strong> <span class="muted">(關聯分:${p.scoreWrong})</span></td>
                    <td><strong style="color:#166534;">${E.escapeHtml(p.targetCode)}</strong> <span class="muted">(關聯分:${p.scoreTarget})</span></td>
                    <td style="white-space:nowrap;">
                      <button type="button" class="btn btn-primary btn-sm" data-hfix-merge-from="${E.escapeHtml(p.wrongCode)}" data-hfix-merge-to="${E.escapeHtml(p.targetCode)}">🔀 併入 ${E.escapeHtml(p.targetCode)}</button>
                      <button type="button" class="btn btn-outline btn-sm" data-hfix-merge-from="${E.escapeHtml(p.targetCode)}" data-hfix-merge-to="${E.escapeHtml(p.wrongCode)}">反向併入 ${E.escapeHtml(p.wrongCode)}</button>
                    </td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>`}
      </div>

      <div class="card health-section-card ${h.negLots.length ? 'sev-warn' : 'sev-ok'}">
        <h4 style="margin:0 0 8px;">4. 負數批號（${h.negLots.length}）</h4>
        ${h.negLots.length === 0 ? `<div class="muted">✅ 正常</div>` : `
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>庫別</th><th>型號</th><th>負數批號</th><th class="num">目前餘量</th><th>可用正批</th><th>一鍵修復</th></tr></thead>
              <tbody>
                ${h.negLots.map(n => `
                  <tr>
                    <td>${n.loc === 'WH' ? '🏬庫房' : '🏭現場'}</td>
                    <td><strong>${E.escapeHtml(n.code)}</strong></td>
                    <td><code>${E.escapeHtml(n.lotNo)}</code></td>
                    <td class="num"><strong style="color:#dc2626;">${n.qty}</strong></td>
                    <td>${n.posSum > 0 ? `<span class="badge badge-green">正批合計 ${n.posSum}（${n.posCount}批）</span>` : `<span class="muted">無可用正批</span>`}</td>
                    <td style="white-space:nowrap;">
                      ${n.posSum > 0 ? `<button type="button" class="btn btn-primary btn-sm" data-hfix-neg="OFFSET" data-nloc="${n.loc}" data-ncode="${E.escapeHtml(n.code)}" data-nlot="${E.escapeHtml(n.lotNo)}" data-nqty="${n.qty}">⚖️ 正批對沖</button>` : ''}
                      <button type="button" class="btn btn-outline btn-sm" data-hfix-neg="ZERO" data-nloc="${n.loc}" data-ncode="${E.escapeHtml(n.code)}" data-nlot="${E.escapeHtml(n.lotNo)}" data-nqty="${n.qty}">⚖️ 盤點補平</button>
                    </td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>`}
      </div>

      <div class="card health-section-card ${h.pendingCompRows.length ? 'sev-info' : 'sev-ok'}">
        <h4 style="margin:0 0 8px;">5. 零組件未扣（${h.pendingCompRows.length}）</h4>
        ${h.pendingCompRows.length === 0 ? `<div class="muted">✅ 正常</div>` : `
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>訂單 PO#LINE</th><th>成品（批號）</th><th>待扣零組件數</th><th>操作</th></tr></thead>
              <tbody>
                ${h.pendingCompRows.map(p => `
                  <tr>
                    <td><strong>${E.escapeHtml(getOrderNo(p.sc))}${p.sc.poLine ? '#' + E.escapeHtml(p.sc.poLine) : ''}</strong></td>
                    <td><strong>${E.escapeHtml(p.row.itemCode)}</strong>（<code>${E.escapeHtml(p.row.lotNo || '--')}</code>）</td>
                    <td><span class="badge badge-yellow">未扣 ${p.pendingCount} 件</span></td>
                    <td style="white-space:nowrap;">
                      <button type="button" class="btn btn-danger btn-sm" data-hfix-comp-sid="${E.escapeHtml(p.sc.schedId)}" data-hfix-comp-idx="${p.rowIdx}">📉 補扣</button>
                      <button type="button" class="btn btn-outline btn-sm" data-hfix-open="${E.escapeHtml(p.sc.schedId)}" data-hfix-exp="${E.escapeHtml(p.sc.schedId + '__' + p.rowIdx)}">🔍 核對</button>
                    </td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>`}
      </div>`;

    box.querySelectorAll('[data-hfix-void]').forEach(b => {
      b.addEventListener('click', () => handleFixUnreversedVoid(b.dataset.hfixVoid, b.dataset.hfixMode));
    });
    box.querySelectorAll('[data-hfix-deduct]').forEach(b => {
      b.addEventListener('click', async () => {
        if (await handleBackfillDeductClosedSchedule(b.dataset.hfixDeduct, Number(b.dataset.hfixQty) || 0, false)) renderAdminPanel();
      });
    });
    box.querySelectorAll('[data-hfix-exempt]').forEach(b => {
      b.addEventListener('click', async () => {
        if (await handleMarkScheduleDeductExempt(b.dataset.hfixExempt, false)) renderAdminPanel();
      });
    });
    box.querySelectorAll('[data-hfix-merge-from]').forEach(b => {
      b.addEventListener('click', () => handleMergeTypoItem(b.dataset.hfixMergeFrom, b.dataset.hfixMergeTo));
    });
    box.querySelectorAll('[data-hfix-neg]').forEach(b => {
      b.addEventListener('click', () => handleFixNegativeLot(b.dataset.nloc, b.dataset.ncode, b.dataset.nlot, Number(b.dataset.nqty) || 0, b.dataset.hfixNeg));
    });
    box.querySelectorAll('[data-hfix-comp-sid]').forEach(b => {
      b.addEventListener('click', async () => {
        if (await handleDeductComponentsStock(b.dataset.hfixCompSid, Number(b.dataset.hfixCompIdx), false)) renderAdminPanel();
      });
    });
    box.querySelectorAll('[data-hfix-open]').forEach(b => {
      b.addEventListener('click', () => openOrderDetailModal(b.dataset.hfixOpen, b.dataset.hfixExp || ''));
    });
  }

  /* ---------- 4.2 主控台：出貨排程管理 ---------- */
  function renderAdminSchedules(box) {
    box.innerHTML = `
      <div class="card">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:10px;">
          <div class="chip-group" id="admin-sched-filter-chips">
            <button type="button" class="chip ${(CState.schedViewFilter || 'OPEN') === 'OPEN' ? 'active' : ''}" data-scfilter="OPEN">📌 待出貨</button>
            <button type="button" class="chip ${CState.schedViewFilter === 'CLOSED' ? 'active' : ''}" data-scfilter="CLOSED">✅ 已出貨</button>
            <button type="button" class="chip ${CState.schedViewFilter === 'ALL' ? 'active' : ''}" data-scfilter="ALL">全部</button>
          </div>
          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            <button type="button" class="btn btn-outline btn-sm" id="btn-adm-sched-excel">📥 匯入排程</button>
            <button type="button" class="btn btn-primary btn-sm" id="btn-adm-sched-new">＋ 新增排程</button>
          </div>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>燈號</th><th>PO 單號 / 接單日</th><th>品項分批明細</th><th>最早出貨日</th><th class="num">已出 / 總數</th><th>操作</th></tr></thead>
            <tbody id="admin-sched-tbody"></tbody>
          </table>
        </div>
