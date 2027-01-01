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
    normalizeFuzzy, isLikelyTypoPair, matchMultiKeywords, scorePrimaryMatch,
    mountSearchCombo, scanAndEnhanceAllControls,
    localTodayStr, sanitizeFirebaseKey, formatItemSpecInline,
    getOrderNo, selectHasValue, isWhExcelManagedItem, isWhExcelSyncedLot,
    getAvailableLotsForItem, getOutboundQtyForSched,
    getSmartLotOptions, confirmNegativeLotGuard, autoAllocateFifoFromList,
    emailToKey, genId, serverNow, ensureFirebaseRefs, formatLocationFlow, formatOrderTag,
    openReasonModal, buildItemOptionsHtml, getBomSteps, getStepInputs, commitMultiPath, switchTabSafe,
    stripAdminText, nextPreInvLot, applyNavReorgUi, isSimTabEl, clearRelHistory, updateTraceBackBtn,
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
  function updateWhExcelManagedWarning(warnEl) {
    if (!warnEl) return;
    warnEl.innerHTML = '';
    warnEl.classList.add('hidden');
  }

  function renderFieldPanel() {
    const mount = document.getElementById('console-field-mount');
    if (!mount) return;
    if (!S.auth.isAuthorized) {
      mount.innerHTML = `<div class="empty-state">請先登入</div>`;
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
        <div><strong>🔁 更正重開中</strong></div>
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
    const initLot = (draft && draft.lotNo) || '';

    card.innerHTML = `
      <form id="form-inbound">
        <h3 style="margin-top:0;">📥 進貨</h3>
        <div class="form-row-2">
          <div><label>日期</label><input type="date" id="fi-date" class="input" value="${E.escapeHtml(initDate)}" required /></div>
          <div>
            <label>庫別</label>
            <select id="fi-loc" class="input" data-no-search="1">
              <option value="WH" ${initLoc === 'WH' ? 'selected' : ''}>🏬 庫房</option>
              <option value="FLOOR" ${initLoc === 'FLOOR' ? 'selected' : ''}>🏭 現場</option>
            </select>
          </div>
        </div>
        <div class="form-row">
          <label>型號</label>
          <select id="fi-item" class="input" required>${buildItemOptionsHtml(null, initItem, 'DUAL')}</select>
        </div>
        <div class="form-row-2">
          <div><label>批號 *</label><div id="fi-lot-slot"></div></div>
          <div><label>數量</label><input type="number" id="fi-qty" class="input" min="0.0001" step="0.0001" value="${initQty}" required /></div>
        </div>
        <details class="wms-more-fields">
          <summary>更多欄位（廠商、備註）</summary>
          <div class="form-row-2" style="margin-bottom:0;">
            <div><label>廠商</label><input type="text" id="fi-supplier" class="input" placeholder="如：訓豐、金展" /></div>
            <div><label>備註</label><input type="text" id="fi-note" class="input" /></div>
          </div>
        </details>
        <button type="submit" class="btn btn-primary btn-block">✅ 送出</button>
      </form>`;

    const itemSel = card.querySelector('#fi-item');
    const locSel = card.querySelector('#fi-loc');
    const lotCombo = mountSearchCombo(card.querySelector('#fi-lot-slot'), {
      allowCustom: true, required: true, value: initLot, placeholder: '進貨批號',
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
        <h3 style="margin-top:0;">🔄 調撥</h3>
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
          <div><label>日期</label><input type="date" id="ft-date" class="input" value="${E.escapeHtml(initDate)}" required /></div>
          <div>
            <label>型號</label>
            <select id="ft-item" class="input" required>${buildItemOptionsHtml(null, initItem, 'DUAL')}</select>
          </div>
        </div>
        <div class="form-row-2">
          <div><label>批號</label><div id="ft-lot-slot"></div></div>
          <div>
            <div class="qty-label-row"><label>數量</label><button type="button" class="qty-fill-btn" id="btn-ft-fill-all">全帶</button></div>
            <input type="number" id="ft-qty" class="input" min="0.0001" step="0.0001" value="${initQty}" required />
          </div>
        </div>
        <details class="wms-more-fields" ${initSched ? 'open' : ''}>
          <summary>更多欄位（訂單、備註）</summary>
          <div class="form-row-2" style="margin-bottom:0;">
            <div>
              <label>訂單</label>
              <select id="ft-sched" class="input">
                <option value="">無</option>
                ${openScheds.map(sc => `<option value="${E.escapeHtml(sc.schedId)}" ${sc.schedId === initSched ? 'selected' : ''}>${E.escapeHtml(getOrderNo(sc) + (sc.poLine ? '#' + sc.poLine : '') + ' — ' + sc.itemCode + ' × ' + sc.qty + ' (' + (sc.dueDate || '待排期') + ')')}</option>`).join('')}
              </select>
            </div>
            <div><label>備註</label><input type="text" id="ft-note" class="input" /></div>
          </div>
        </details>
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
      else E.showToast('此批無庫存', 'error');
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
      .filter(code => getBomSteps(S.boms[code]).length > 0)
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
    const initLot = (draft && draft.lotNo) || '';
    const initGood = (draft && draft.goodQty != null) ? draft.goodQty : 10;
    const initScrap = (draft && draft.scrapQty != null) ? draft.scrapQty : 0;
    const initRework = (draft && draft.reworkQty != null) ? draft.reworkQty : 0;
    const initDest = (draft && draft.location) || 'FLOOR';
    const openScheds = Object.values(S.schedules || {}).filter(s => s && s.status !== 'CLOSED' && s.status !== 'AUTO_CLOSED');

    const wkMoreOpen = Boolean((draft && draft.schedId) || Number(initScrap) > 0 || Number(initRework) > 0);
    card.innerHTML = `
      <form id="form-worklog">
        <h3 style="margin-top:0;">⚙️ 報工</h3>
        <div class="form-row-2">
          <div><label>日期</label><input type="date" id="fw-date" class="input" value="${E.escapeHtml(initDate)}" required /></div>
          <div>
            <label>型號</label>
            <select id="fw-item" class="input" required>
              ${bomItems.map(c => `<option value="${E.escapeHtml(c)}" ${c === initTarget ? 'selected' : ''}>${E.escapeHtml(c)}${S.items && S.items[c] && S.items[c].name && S.items[c].name !== c ? ' — ' + E.escapeHtml(S.items[c].name) : ''}</option>`).join('')}
            </select>
          </div>
        </div>
        <div class="form-row-2">
          <div><label>站別</label><select id="fw-step" class="input" data-no-search="1"></select></div>
          <div>
            <label>入庫</label>
            <select id="fw-dest" class="input" data-no-search="1">
              <option value="FLOOR" ${initDest === 'FLOOR' ? 'selected' : ''}>🏭 現場</option>
              <option value="WH" ${initDest === 'WH' ? 'selected' : ''}>🏬 庫房</option>
            </select>
          </div>
        </div>
        <div class="form-row-2">
          <div>
            <div class="qty-label-row"><label>批號</label><button type="button" class="qty-fill-btn" id="btn-fw-auto-lot">↺ 自動</button></div>
            <input type="text" id="fw-lot" class="input" value="${E.escapeHtml(initLot)}" placeholder="批號" required />
          </div>
          <div><label>良品數</label><input type="number" id="fw-good" class="input" min="0" step="0.0001" value="${initGood}" required /></div>
        </div>
        <div id="fw-mat-alloc-area" style="margin:10px 0;"></div>
        <details class="wms-more-fields" ${wkMoreOpen ? 'open' : ''}>
          <summary>更多欄位（報廢、重工、訂單、備註）</summary>
          <div class="form-row-2">
            <div><label>報廢數</label><input type="number" id="fw-scrap" class="input" min="0" step="0.0001" value="${initScrap}" /></div>
            <div><label>待重工數</label><input type="number" id="fw-rework" class="input" min="0" step="0.0001" value="${initRework}" /></div>
          </div>
          <div class="form-row-2" style="margin-bottom:0;">
            <div>
              <label>訂單</label>
              <select id="fw-sched" class="input">
                <option value="">無</option>
                ${openScheds.map(sc => `<option value="${E.escapeHtml(sc.schedId)}" ${draft && draft.schedId === sc.schedId ? 'selected' : ''}>${E.escapeHtml(getOrderNo(sc) + (sc.poLine ? '#' + sc.poLine : '') + ' — ' + sc.itemCode + ' × ' + sc.qty)}</option>`).join('')}
              </select>
            </div>
            <div><label>備註</label><input type="text" id="fw-note" class="input" /></div>
          </div>
        </details>
        <button type="submit" class="btn btn-primary btn-block">⚙️ 送出</button>
      </form>`;

    const itemSel = card.querySelector('#fw-item');
    const stepSel = card.querySelector('#fw-step');
    const goodInp = card.querySelector('#fw-good');
    const scrapInp = card.querySelector('#fw-scrap');
    const reworkInp = card.querySelector('#fw-rework');
    const matArea = card.querySelector('#fw-mat-alloc-area');

    const getSteps = () => getBomSteps(S.boms && S.boms[itemSel.value]).slice().sort((a, b) => (a.seq || 0) - (b.seq || 0));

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
      const inputs = getStepInputs(st);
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

    const lotInp = card.querySelector('#fw-lot');
    const schedSelW = card.querySelector('#fw-sched');
    const dateInpW = card.querySelector('#fw-date');
    let lotManuallyEdited = Boolean(draft && draft.lotNo);

    const computeAutoWorklogLot = () => {
      const itObj = S.items && S.items[itemSel.value];
      const isSemi = Boolean(itObj && itObj.type === 'SEMI');
      if (isSemi) {
        // 半成品：自動帶入領用原料的進貨批號（可自行修改）
        const matLotInps = matArea.querySelectorAll('.fw-splits-box .wms-combo-input');
        for (const el of matLotInps) {
          const v = el.value.trim();
          if (v && v !== 'UNASSIGNED-NEG' && v !== '無批號' && v !== '目前無批號') return v;
        }
        return '';
      }
      // 成品：有綁訂單帶 INVOICE，無訂單（預庫存）用全廠共用流水號 PRE.INV{YY}{NNN}
      const scObj = schedSelW.value ? (S.schedules && S.schedules[schedSelW.value]) : null;
      if (scObj && scObj.invoiceNo && String(scObj.invoiceNo).toUpperCase() !== 'TBD') {
        return String(scObj.invoiceNo).trim();
      }
      return nextPreInvLot(dateInpW.value || localTodayStr(0));
    };

    const syncAutoWorklogLot = (force = false) => {
      if (!force && lotManuallyEdited) return;
      const autoLot = computeAutoWorklogLot();
      if (autoLot || force) lotInp.value = autoLot;
    };

    lotInp.addEventListener('input', () => { lotManuallyEdited = true; });
    const autoLotBtn = card.querySelector('#btn-fw-auto-lot');
    if (autoLotBtn) autoLotBtn.addEventListener('click', () => { lotManuallyEdited = false; syncAutoWorklogLot(true); });
    matArea.addEventListener('change', () => {
      const itObj = S.items && S.items[itemSel.value];
      if (itObj && itObj.type === 'SEMI' && !lotManuallyEdited) syncAutoWorklogLot(false);
    });
    matArea.addEventListener('input', () => {
      const itObj = S.items && S.items[itemSel.value];
      if (itObj && itObj.type === 'SEMI' && !lotManuallyEdited) syncAutoWorklogLot(false);
    });
    schedSelW.addEventListener('change', () => { lotManuallyEdited = false; syncAutoWorklogLot(true); });
    dateInpW.addEventListener('change', () => {
      if (!schedSelW.value && !lotManuallyEdited) syncAutoWorklogLot(false);
    });

    const refreshSteps = () => {
      const steps = getSteps();
      stepSel.innerHTML = steps.map((st, idx) => `<option value="${idx}">第 ${st.seq || (idx + 1)} 站：${E.escapeHtml(st.stepName || st.name || '加工')}${idx === steps.length - 1 ? '（末站入庫）' : ''}</option>`).join('');
      stepSel.value = String(steps.length - 1);
      refreshMatAllocation();
      syncAutoWorklogLot(false);
    };

    refreshSteps();
    itemSel.addEventListener('change', () => { lotManuallyEdited = false; refreshSteps(); });
    stepSel.addEventListener('change', () => { refreshMatAllocation(); syncAutoWorklogLot(false); });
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
        invoiceNo: (sc && sc.invoiceNo && String(sc.invoiceNo).toUpperCase() !== 'TBD') ? sc.invoiceNo : (/^PRE\.INV/i.test(card.querySelector('#fw-lot').value.trim()) ? card.querySelector('#fw-lot').value.trim() : ''),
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
    const initLoc = 'WH';
    const initItem = (draft && draft.itemCode) || '';
    const initQty = (draft && draft.qty != null) ? draft.qty : 1;
    const initInv = (draft && draft.invoiceNo) || '';
    const initSched = (draft && draft.schedId) || '';
    const openScheds = Object.values(S.schedules || {})
      .filter(s => s && s.status !== 'CLOSED' && s.status !== 'AUTO_CLOSED')
      .sort((a, b) => String(a.dueDate || '9999').localeCompare(String(b.dueDate || '9999')));

    card.innerHTML = `
      <form id="form-outbound">
        <h3 style="margin-top:0;">🚚 出貨</h3>
        <div class="form-row-2">
          <div><label>日期</label><input type="date" id="fo-date" class="input" value="${E.escapeHtml(initDate)}" required /></div>
          <div>
            <label>庫別</label>
            <input type="hidden" id="fo-loc" value="WH" />
            <div class="input" style="background:#f8fafc; color:#334155; font-weight:700; display:flex; align-items:center;">🏬 庫房</div>
          </div>
        </div>
        <div id="fo-wh-warn" class="hidden"></div>
        <div class="form-row-2">
          <div><label>型號</label><select id="fo-item" class="input" required>${buildItemOptionsHtml(null, initItem, 'DUAL')}</select></div>
          <div><label>批號</label><div id="fo-lot-slot"></div></div>
        </div>
        <div class="form-row-2">
          <div><label>數量</label><input type="number" id="fo-qty" class="input" min="0.0001" step="0.0001" value="${initQty}" required /></div>
          <div><label>INVOICE *</label><input type="text" id="fo-inv" class="input" value="${E.escapeHtml(initInv)}" placeholder="INVOICE" required /></div>
        </div>
        <details class="wms-more-fields" ${initSched ? 'open' : ''}>
          <summary>綁定訂單（自動帶數量與 INVOICE）</summary>
          <div class="form-row" style="margin-bottom:0;">
            <select id="fo-sched" class="input">
              <option value="">無</option>
              ${openScheds.map(sc => {
                const rem = E.roundQty(Math.max(0, (Number(sc.qty) || 0) - (Number(sc.shippedQty) || 0)));
                return `<option value="${E.escapeHtml(sc.schedId)}" ${sc.schedId === initSched ? 'selected' : ''}>${E.escapeHtml(getOrderNo(sc) + (sc.poLine ? '#' + sc.poLine : '') + (sc.invoiceNo ? ' [' + sc.invoiceNo + ']' : '') + ' — ' + sc.itemCode + ' 欠' + rem + ' (' + (sc.dueDate || '待排期') + ')')}</option>`;
              }).join('')}
            </select>
          </div>
        </details>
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
      options: getSmartLotOptions(itemSel.value, 'WH', true)
    });

    const syncLots = (autoPick = true) => {
      updateWhExcelManagedWarning(whWarn);
      const opts = getSmartLotOptions(itemSel.value, 'WH', true);
      lotCombo.setOptions(opts);
      if (autoPick) {
        const pos = opts.find(o => o.isPrimaryPos);
        lotCombo.setValue(pos ? pos.value : (opts[0] ? opts[0].value : ''), true);
      }
    };
    syncLots(!(draft && draft.lotNo));

    itemSel.addEventListener('change', () => syncLots(true));
    schedSel.addEventListener('change', () => {
      const sc = S.schedules && S.schedules[schedSel.value];
      if (!sc) return;
      if (selectHasValue(itemSel, sc.itemCode)) { itemSel.value = sc.itemCode; syncLots(true); }
      const rem = E.roundQty(Math.max(0, (Number(sc.qty) || 0) - (Number(sc.shippedQty) || 0)));
      if (rem > 0) qtyInp.value = String(rem);
      invInp.value = (sc.invoiceNo && String(sc.invoiceNo).toUpperCase() !== 'TBD') ? sc.invoiceNo : '';
    });

    card.querySelector('#form-outbound').addEventListener('submit', async e => {
      e.preventDefault();
      if (!resolveAllCalcInputs(card)) return;
      const itemCode = itemSel.value, lotNo = lotCombo.getValue();
      const qty = E.roundQty(parseNumOrExpr(qtyInp.value, 0));
      const invVal = invInp.value.trim();
      if (!invVal || invVal.toUpperCase() === 'TBD') { invInp.focus(); return E.showToast('請填寫有效的 INVOICE（不可空白）', 'error'); }
      if (!itemCode || !lotNo || qty <= 0) return E.showToast('請填型號、批號與數量', 'error');

      if (!confirmNegativeLotGuard([{ itemCode, lotNo, location: 'WH', deductQty: qty }], '出貨扣帳')) return;

      const sc = schedSel.value ? S.schedules[schedSel.value] : null;
      const ts = serverNow(), txId = genId('OUT'), logId = genId('LOG'), qId = genId('Q');
      const tx = {
        txId, txType: 'OUTBOUND', location: 'WH', status: 'ACTIVE',
        txDate: card.querySelector('#fo-date').value || localTodayStr(0),
        itemCode, goodQty: qty, scrapQty: 0, reworkQty: 0, lotNo, consumedLots: [],
        schedId: sc ? sc.schedId : '', poNumber: sc ? getOrderNo(sc) : '', poLine: sc ? (sc.poLine || '') : '',
        invoiceNo: invInp.value.trim() || (sc ? (sc.invoiceNo || '') : ''),
        replacesTxId: CState.replacesTxId || '', operatorAlias: S.auth.alias, createdAt: ts
      };
      const audit = {
        logId, action: 'TX_CREATE', refTxId: txId, operatorEmail: S.auth.email, operatorAlias: S.auth.alias,
        customerOrTarget: tx.poNumber ? `PO:${tx.poNumber}` : `INV:${invVal}`,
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
        <h3 style="margin-top:0; color:#991b1b;">🗑️ 報廢</h3>
        <div class="form-row-2">
          <div><label>日期</label><input type="date" id="fs-date" class="input" value="${E.escapeHtml(initDate)}" required /></div>
          <div>
            <label>庫別</label>
            <select id="fs-loc" class="input" data-no-search="1">
              <option value="FLOOR" ${initLoc === 'FLOOR' ? 'selected' : ''}>🏭 現場</option>
              <option value="WH" ${initLoc === 'WH' ? 'selected' : ''}>🏬 庫房</option>
            </select>
          </div>
        </div>
        <div id="fs-wh-warn" class="hidden"></div>
        <div class="form-row">
          <label>型號</label>
          <select id="fs-item" class="input" required>${buildItemOptionsHtml(null, initItem, 'DUAL')}</select>
        </div>
        <div class="form-row-2">
          <div><label>批號</label><div id="fs-lot-slot"></div></div>
          <div>
            <div class="qty-label-row">
              <label>數量</label>
              <button type="button" class="qty-fill-btn" id="btn-fs-fill-all">全帶</button>
            </div>
            <input type="number" id="fs-qty" class="input" min="0.0001" step="0.0001" value="${initQty}" required />
          </div>
        </div>
        <div class="form-row">
          <label>原因 *</label>
          <div class="reason-chip-bar">
            ${quickReasons.map(r => `<button type="button" class="reason-chip" data-rchip="${E.escapeHtml(r)}">${E.escapeHtml(r)}</button>`).join('')}
          </div>
          <input type="text" id="fs-reason" class="input" value="${E.escapeHtml(initReason)}" placeholder="原因" required />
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
      else E.showToast('此批無庫存', 'error');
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
    const initLot = (draft && draft.lotNo) || `INV.C-${localTodayStr(0).replace(/-/g, '').slice(2)}`;

    card.innerHTML = `
      <form id="form-adjust">
        <h3 style="margin-top:0;">⚖️ 盤點</h3>
        <div class="form-row-2">
          <div><label>日期</label><input type="date" id="fa-date" class="input" value="${E.escapeHtml(initDate)}" required /></div>
          <div>
            <label>庫別</label>
            <select id="fa-loc" class="input" data-no-search="1">
              <option value="FLOOR" ${initLoc === 'FLOOR' ? 'selected' : ''}>🏭 現場</option>
              <option value="WH" ${initLoc === 'WH' ? 'selected' : ''}>🏬 庫房</option>
            </select>
          </div>
        </div>
        <div id="fa-wh-warn" class="hidden"></div>
        <div class="form-row-2">
          <div><label>型號</label><select id="fa-item" class="input" required>${buildItemOptionsHtml(null, initItem, 'DUAL')}</select></div>
          <div><label>批號</label><div id="fa-lot-slot"></div></div>
        </div>
        <div class="form-row-2">
          <div><label>差額</label><input type="number" id="fa-qty" class="input" step="0.0001" value="${initQty}" required /></div>
          <div><label>原因 *</label><input type="text" id="fa-reason" class="input" placeholder="原因" required /></div>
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
      mount.innerHTML = `<div class="empty-state">請先登入</div>`;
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
        <input type="text" id="ledger-search-inp" class="input" value="${E.escapeHtml(CState.ledgerSearch)}" placeholder="🔍 搜尋..." autocomplete="off" />
        <div class="chip-group" id="ledger-status-chips">
          ${chips.map(c => `<button type="button" class="chip ${CState.ledgerStatus === c.id ? 'active' : ''}" data-lstat="${c.id}">${c.label}</button>`).join('')}
        </div>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>日期</th><th>類型 / 庫別</th><th>型號 / 批號</th><th class="num">良品</th><th class="num">報廢/重工</th><th>訂單 / 操作人</th><th>操作</th></tr></thead>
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
      tbody.innerHTML = `<tr><td colspan="7" class="empty-state">無紀錄</td></tr>`;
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
          <td title="${E.escapeHtml(tx.txId)}"><strong>${E.escapeHtml(tx.txDate || '--')}</strong></td>
          <td><strong>${isScrapTx ? '🗑️ 報廢' : (typeLabel[tx.txType] || tx.txType)}</strong><div class="muted" style="font-size:0.76rem;">${formatLocationFlow(tx)}</div></td>
          <td><strong>${E.escapeHtml(tx.itemCode)}</strong><div class="muted" style="font-size:0.78rem;">批號：${E.escapeHtml(tx.lotNo || '--')}${tx.scrapReason ? `｜${E.escapeHtml(tx.scrapReason)}` : ''}</div></td>
          <td class="num"><strong>${E.roundQty(Number(tx.goodQty) || 0)}</strong></td>
          <td class="num">${E.roundQty(Number(tx.scrapQty) || 0)} / ${E.roundQty(Number(tx.reworkQty) || 0)}</td>
          <td>${orderTag ? `<div><span class="badge badge-blue">${E.escapeHtml(orderTag)}</span></div>` : ''}${stripAdminText(tx.operatorAlias) ? `<div class="muted" style="font-size:0.78rem;">${E.escapeHtml(stripAdminText(tx.operatorAlias))}</div>` : ''}</td>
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
      title: `${reopenAfter ? '🔁 作廢並重開更正' : '↩️ 作廢沖銷'}：${orig.itemCode}（${orig.txDate || '--'}）`,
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
      E.showToast('已完成紅字沖銷', 'success');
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
    const exSteps = getBomSteps(existing);
    if (exSteps.length > 0) {
      return {
        itemCode,
        note: existing.note || '',
        steps: exSteps
          .slice()
          .sort((a, b) => (a.seq || 0) - (b.seq || 0))
          .map((st, idx) => ({
            seq: idx + 1,
            stepName: st.stepName || st.name || `第 ${idx + 1} 站`,
            scrapRate: Number(st.scrapRate) || 0,
            inputs: getStepInputs(st).map(inp => ({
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
      const hasBom = getBomSteps(S.boms && S.boms[c]).length > 0;
      const it = S.items[c];
      const namePart = (it.name && it.name !== c) ? ` — ${it.name}` : '';
      return `<option value="${E.escapeHtml(c)}" ${c === CState.selectedBomPickCode ? 'selected' : ''}>${E.escapeHtml(c + namePart)} (${hasBom ? '已建BOM' : '尚未建檔'})</option>`;
    }).join('');

    mount.innerHTML = `
      <div class="card bom-studio">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap;">
          <div>
            <h3 style="margin:0;">🧩 BOM 編輯</h3>
            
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
        <div class="form-row">
          <label>站別名稱</label>
          <input type="text" class="input bom-step-name" data-sidx="${sIdx}" value="${E.escapeHtml(st.stepName)}" placeholder="如：組裝、精修、包裝" />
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

        <div style="margin-top:4px;">
          ${(st.inputs || []).filter(x => x.itemCode).map(x => `<div>└ <code>${E.escapeHtml(x.itemCode)}</code> × <strong>${x.qtyPerUnit}</strong></div>`).join('') || '<span class="muted">（無額外領料）</span>'}
        </div>
      </div>`).join('');

    box.innerHTML = `
      <div class="bom-studio-grid">
        <div>
          <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:8px;">
            <strong>正在編輯：<span class="badge badge-blue" style="font-size:0.9rem;">${E.escapeHtml(draft.itemCode)}</span></strong>
            <div style="display:flex; gap:6px; align-items:center; flex-wrap:wrap;">
              ${Object.keys(S.boms || {}).filter(k => S.boms[k] && Array.isArray(S.boms[k].steps) && S.boms[k].steps.length && k !== draft.itemCode).length > 0 ? `
                <select id="bom-copy-from-sel" class="input" data-no-search="1" style="width:auto; min-width:155px; padding:4px 8px; font-size:0.82rem;">
                  <option value="">套用現有 BOM</option>
                  ${Object.keys(S.boms || {}).filter(k => S.boms[k] && Array.isArray(S.boms[k].steps) && S.boms[k].steps.length && k !== draft.itemCode).sort().map(k => `<option value="${E.escapeHtml(k)}">${E.escapeHtml(k)}</option>`).join('')}
                </select>
                <button type="button" class="btn btn-outline btn-sm" id="btn-bom-copy-from">📋 套用</button>` : ''}
              <button type="button" class="btn btn-outline btn-sm" id="btn-bom-add-step">＋ 加站別</button>
            </div>
          </div>
          ${stepsHtml}
          <div class="form-row">
            <label>BOM 備註</label>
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

    box.querySelectorAll('.bom-inp-qty').forEach(inp => {
      inp.addEventListener('change', () => {
        draft.steps[Number(inp.dataset.sidx)].inputs[Number(inp.dataset.iidx)].qtyPerUnit = parseNumOrExpr(inp.value, 1);
      });
    });
    box.querySelector('#bom-draft-note').addEventListener('input', e => { draft.note = e.target.value; });

    const copyFromBtn = box.querySelector('#btn-bom-copy-from');
    if (copyFromBtn) {
      copyFromBtn.addEventListener('click', () => {
        const srcCode = (box.querySelector('#bom-copy-from-sel') || {}).value;
        if (!srcCode || !S.boms || !S.boms[srcCode]) return E.showToast('請先選要套用的來源 BOM', 'error');
        const srcDraft = createEmptyBomDraft(srcCode);
        draft.note = srcDraft.note || draft.note;
        draft.steps = srcDraft.steps;
        E.showToast(`已套用 ${srcCode} 的 BOM，微調後記得儲存`, 'success');
        renderBomEditorBody(box);
      });
    }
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
        scrapRate: 0,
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

  function openCopyBomModal(sourceCode) {
    const srcBom = S.boms && S.boms[sourceCode];
    if (!srcBom) return E.showToast('查無來源 BOM', 'error');
    const targetOpts = Object.values(S.items || {})
      .filter(it => it && !it.archived && it.code !== sourceCode)
      .sort((a, b) => String(a.code).localeCompare(String(b.code)))
      .map(it => {
        const has = getBomSteps(S.boms && S.boms[it.code]).length > 0;
        return `<option value="${E.escapeHtml(it.code)}">${E.escapeHtml(it.code)}${has ? '（已有BOM，套用後可覆蓋）' : ''}</option>`;
      }).join('');
    const wrap = document.createElement('div');
    wrap.className = 'wms-modal-backdrop';
    wrap.innerHTML = `
      <div class="wms-modal">
        <h3>📋 複製 BOM：${E.escapeHtml(sourceCode)}</h3>
        
        <div class="form-row">
          <label>目標型號</label>
          <select id="copy-bom-target" class="input">${targetOpts}</select>
        </div>
        <div class="wms-modal-actions">
          <button type="button" class="btn btn-outline" id="cbom-cancel">取消</button>
          <button type="button" class="btn btn-primary" id="cbom-ok">套用並編輯</button>
        </div>
      </div>`;
    document.body.appendChild(wrap);
    scanAndEnhanceAllControls(wrap);
    const close = () => wrap.remove();
    wrap.querySelector('#cbom-cancel').addEventListener('click', close);
    wrap.querySelector('#cbom-ok').addEventListener('click', () => {
      const dst = wrap.querySelector('#copy-bom-target').value;
      if (!dst) return E.showToast('請選目標型號', 'error');
      const cloned = createEmptyBomDraft(sourceCode);
      CState.selectedBomPickCode = dst;
      CState.bomDraft = { itemCode: dst, note: cloned.note, steps: cloned.steps };
      CState.bomEditorOpen = true;
      close();
      renderBomConsole();
      const studio = document.querySelector('.bom-studio');
      if (studio) studio.scrollIntoView({ behavior: 'smooth', block: 'start' });
      E.showToast(`已複製 ${sourceCode} 至 ${dst}（尚未儲存）`, 'success');
    });
  }

  let isDecoratingBom = false;
  function decoratePublicBomCards() {
    const viewer = document.getElementById('public-bom-viewer');
    if (!viewer || isDecoratingBom) return;
    isDecoratingBom = true;
    if (CState.bomObserver) CState.bomObserver.disconnect();
    try {
      // 移除公開 BOM 卡片上殘留的不良率／損耗顯示
      viewer.querySelectorAll('.badge, span, small').forEach(el => {
        if (el.children.length === 0 && /(?:不良率|損耗)\s*\d/i.test(el.textContent || '')) {
          el.style.display = 'none';
        }
      });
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
          <button type="button" class="btn btn-outline btn-sm" data-cbom="${E.escapeHtml(matched)}">📋 複製</button>
          <button type="button" class="btn btn-outline btn-sm" data-ebom="${E.escapeHtml(matched)}">✏️ 編輯</button>
          <button type="button" class="btn btn-danger btn-sm" data-dbom="${E.escapeHtml(matched)}">🗑️ 刪除</button>`;
        bar.querySelector('[data-cbom]').addEventListener('click', () => openCopyBomModal(matched));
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
  function getTypoIgnoreList(it) {
    if (!it || !it.typoIgnoreList) return [];
    if (Array.isArray(it.typoIgnoreList)) return it.typoIgnoreList.filter(Boolean).map(String);
    if (typeof it.typoIgnoreList === 'object') return Object.values(it.typoIgnoreList).filter(Boolean).map(String);
    return [];
  }

  function isTypoPairIgnored(codeA, codeB) {
    const itA = S.items && S.items[codeA];
    const itB = S.items && S.items[codeB];
    return getTypoIgnoreList(itA).includes(codeB) || getTypoIgnoreList(itB).includes(codeA);
  }

  async function handleToggleIgnoreTypoPair(codeA, codeB, ignore = true) {
    const itA = S.items && S.items[codeA];
    const itB = S.items && S.items[codeB];
    if (!itA || !itB) return E.showToast('找不到型號', 'error');

    const setA = new Set(getTypoIgnoreList(itA));
    const setB = new Set(getTypoIgnoreList(itB));
    if (ignore) {
      setA.add(codeB);
      setB.add(codeA);
    } else {
      setA.delete(codeB);
      setB.delete(codeA);
    }
    const nextA = Array.from(setA);
    const nextB = Array.from(setB);
    const ts = serverNow(), logId = genId('LOGIG'), qId = genId('QIG');
    const audit = {
      logId,
      action: ignore ? 'TYPO_IGNORE' : 'TYPO_UNIGNORE',
      refTxId: `${codeA}|${codeB}`,
      operatorEmail: S.auth.email,
      operatorAlias: S.auth.alias,
      customerOrTarget: `${codeA} / ${codeB}`,
      reason: ignore ? `確認不同型號：${codeA} ≠ ${codeB}` : `恢復錯號提醒：${codeA} / ${codeB}`,
      serverTime: ts
    };
    const updates = {
      [`public_view/items/${codeA}/typoIgnoreList`]: nextA.length ? nextA : null,
      [`public_view/items/${codeB}/typoIgnoreList`]: nextB.length ? nextB : null,
      [`private_console/audit_logs/${logId}`]: audit,
      [`private_console/sync_queue/${qId}`]: audit,
      'private_console/sync_flags/mirrorDirty': true
    };
    try {
      await commitMultiPath(updates);
      if (S.items[codeA]) {
        if (nextA.length) S.items[codeA].typoIgnoreList = nextA;
        else delete S.items[codeA].typoIgnoreList;
      }
      if (S.items[codeB]) {
        if (nextB.length) S.items[codeB].typoIgnoreList = nextB;
        else delete S.items[codeB].typoIgnoreList;
      }
      invalidateIndexes();
      E.showToast(ignore ? `已標記沒問題：${codeA} ≠ ${codeB}` : `已恢復提醒：${codeA} / ${codeB}`, 'success');
      renderAdminPanel();
    } catch (err) { E.showToast('操作失敗：' + err.message, 'error'); }
  }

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
        if (nonExcelWh > 0.0001) {
          closedUndeducted.push({ sc, missingQ, nonExcelWh });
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
    const ignoredTypoPairs = [];
    bucketsByNum.forEach(group => {
      if (group.length < 2) return;
      group.sort();
      for (let i = 0; i < group.length; i++) {
        for (let j = i + 1; j < group.length; j++) {
          if (isLikelyTypoPair(group[i], group[j])) {
            const score = (c) => (S.boms && S.boms[c] ? 20 : 0) + (items[c] && items[c].whManagedByExcel ? 15 : 0) + (txCountByItem[c] || 0) + (schedCountByItem[c] || 0) * 3;
            const sA = score(group[i]), sB = score(group[j]);
            const [wrongCode, targetCode] = sA <= sB ? [group[i], group[j]] : [group[j], group[i]];
            const pairObj = { wrongCode, targetCode, scoreWrong: Math.min(sA, sB), scoreTarget: Math.max(sA, sB) };
            if (isTypoPairIgnored(group[i], group[j])) ignoredTypoPairs.push(pairObj);
            else typoPairs.push(pairObj);
          }
        }
      }
    });

    const totalAlertCount = unreversedVoids.length + closedUndeducted.length + negLots.length + typoPairs.length;
    const res = { unreversedVoids, closedUndeducted, negLots, typoPairs, ignoredTypoPairs, pendingCompRows, totalAlertCount };
    Idx.healthCache = res;
    Idx.healthCacheVersion = Idx.version;
    return res;
  }

  function renderAdminPanel() {
    const mount = document.getElementById('console-admin-mount');
    if (!mount) return;
    if (!S.auth.isAuthorized || S.auth.role !== 'admin') {
      mount.innerHTML = `<div class="empty-state">權限不足</div>`;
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
        if (!S.boms || !S.boms[targetCode]) updates[`public_view/boms/${targetCode}`] = { ...bom, itemCode: targetCode, steps: nextSteps, updatedAt: ts };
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

      ${h.totalAlertCount === 0 && h.pendingCompRows.length === 0 ? `<div class="card health-section-card sev-ok"><div class="ok-callout" style="margin:0;">✅ 帳務全部正常</div></div>` : ''}

      ${h.unreversedVoids.length > 0 ? `
      <div class="card health-section-card sev-high">
        <h4 style="margin:0 0 8px;">🔴 作廢漏沖銷（${h.unreversedVoids.length}）</h4>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>日期</th><th>類型 / 庫別</th><th>型號 / 批號</th><th class="num">數量</th><th>修復</th></tr></thead>
            <tbody>
              ${h.unreversedVoids.map(tx => `
                <tr>
                  <td title="${E.escapeHtml(tx.txId)}"><strong>${E.escapeHtml(tx.txDate || '--')}</strong></td>
                  <td>${E.escapeHtml(tx.txType)} / ${formatLocationFlow(tx)}</td>
                  <td><strong>${E.escapeHtml(tx.itemCode)}</strong><div class="muted">${E.escapeHtml(tx.lotNo || '--')}</div></td>
                  <td class="num"><strong>${E.roundQty(Number(tx.goodQty) || 0)}</strong></td>
                  <td style="white-space:nowrap;">
                    <button type="button" class="btn btn-danger btn-sm" data-hfix-void="${E.escapeHtml(tx.txId)}" data-hfix-mode="REVERSE">↩️ 補沖銷</button>
                    <button type="button" class="btn btn-outline btn-sm" data-hfix-void="${E.escapeHtml(tx.txId)}" data-hfix-mode="RESTORE">恢復</button>
                  </td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>
      </div>` : ''}

      ${h.closedUndeducted.length > 0 ? `
      <div class="card health-section-card sev-warn">
        <h4 style="margin:0 0 8px;">🟡 結案未扣帳（${h.closedUndeducted.length}）</h4>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>PO#LINE / INV</th><th>出貨日</th><th>型號</th><th class="num">缺扣</th><th>庫房</th><th>修復</th></tr></thead>
            <tbody>
              ${h.closedUndeducted.map(({ sc, missingQ, nonExcelWh }) => `
                <tr>
                  <td><strong>${E.escapeHtml(getOrderNo(sc))}${sc.poLine ? '#' + E.escapeHtml(sc.poLine) : ''}</strong>${sc.invoiceNo ? ` <span class="badge badge-blue">${E.escapeHtml(sc.invoiceNo)}</span>` : ''}</td>
                  <td>${E.escapeHtml(sc.dueDate || '--')}</td>
                  <td><strong>${E.escapeHtml(sc.itemCode)}</strong></td>
                  <td class="num"><strong>${missingQ}</strong></td>
                  <td><strong>${nonExcelWh}</strong></td>
                  <td style="white-space:nowrap;">
                    <button type="button" class="btn btn-danger btn-sm" data-hfix-deduct="${E.escapeHtml(sc.schedId)}" data-hfix-qty="${missingQ}">🚚 補扣(${missingQ})</button>
                    <button type="button" class="btn btn-outline btn-sm" data-hfix-exempt="${E.escapeHtml(sc.schedId)}">📌 免扣</button>
                    <button type="button" class="btn btn-outline btn-sm btn-icon-sq" data-hfix-open="${E.escapeHtml(sc.schedId)}" title="查看詳情">🔍</button>
                  </td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>
      </div>` : ''}

      ${(h.typoPairs.length > 0 || (h.ignoredTypoPairs || []).length > 0) ? `
      <div class="card health-section-card ${h.typoPairs.length ? 'sev-warn' : 'sev-ok'}">
        ${h.typoPairs.length > 0 ? `
          <h4 style="margin:0 0 8px;">🟡 疑似錯號（${h.typoPairs.length}）</h4>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>疑似錯號</th><th>合併到</th><th>修復</th></tr></thead>
              <tbody>
                ${h.typoPairs.map(p => `
                  <tr>
                    <td><strong style="color:#991b1b;">${E.escapeHtml(p.wrongCode)}</strong></td>
                    <td><strong style="color:#166534;">${E.escapeHtml(p.targetCode)}</strong></td>
                    <td style="white-space:nowrap;">
                      <button type="button" class="btn btn-success btn-sm" data-hfix-typo-ok-a="${E.escapeHtml(p.wrongCode)}" data-hfix-typo-ok-b="${E.escapeHtml(p.targetCode)}">✅ 沒問題</button>
                      <button type="button" class="btn btn-primary btn-sm" data-hfix-merge-from="${E.escapeHtml(p.wrongCode)}" data-hfix-merge-to="${E.escapeHtml(p.targetCode)}">🔀 併入 ${E.escapeHtml(p.targetCode)}</button>
                      <button type="button" class="btn btn-outline btn-sm" data-hfix-merge-from="${E.escapeHtml(p.targetCode)}" data-hfix-merge-to="${E.escapeHtml(p.wrongCode)}">反向併入 ${E.escapeHtml(p.wrongCode)}</button>
                    </td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>` : ''}
        ${(h.ignoredTypoPairs || []).length > 0 ? `
          <details style="${h.typoPairs.length ? 'margin-top:10px;' : ''} font-size:0.84rem;">
            <summary class="muted" style="cursor:pointer;">已標記沒問題（${h.ignoredTypoPairs.length} 組）</summary>
            <div style="margin-top:6px; display:flex; flex-direction:column; gap:6px;">
              ${h.ignoredTypoPairs.map(p => `
                <div style="display:flex; align-items:center; justify-content:space-between; gap:8px; padding:6px 10px; background:#f8fafc; border:1px solid var(--border); border-radius:8px;">
                  <span><strong>${E.escapeHtml(p.wrongCode)}</strong> ≠ <strong>${E.escapeHtml(p.targetCode)}</strong></span>
                  <button type="button" class="btn btn-outline btn-sm" data-hfix-typo-restore-a="${E.escapeHtml(p.wrongCode)}" data-hfix-typo-restore-b="${E.escapeHtml(p.targetCode)}">↩️ 恢復</button>
                </div>`).join('')}
            </div>
          </details>` : ''}
      </div>` : ''}

      ${h.negLots.length > 0 ? `
      <div class="card health-section-card sev-warn">
        <h4 style="margin:0 0 8px;">🟡 負數批號（${h.negLots.length}）</h4>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>庫別</th><th>型號</th><th>批號</th><th class="num">數量</th><th>正批</th><th>修復</th></tr></thead>
            <tbody>
              ${h.negLots.map(n => `
                <tr>
                  <td>${n.loc === 'WH' ? '🏬庫房' : '🏭現場'}</td>
                  <td><strong>${E.escapeHtml(n.code)}</strong></td>
                  <td><code>${E.escapeHtml(n.lotNo)}</code></td>
                  <td class="num"><strong style="color:#dc2626;">${n.qty}</strong></td>
                  <td>${n.posSum > 0 ? `<span class="badge badge-green">${n.posSum}（${n.posCount}批）</span>` : `<span class="muted">無</span>`}</td>
                  <td style="white-space:nowrap;">
                    ${n.posSum > 0 ? `<button type="button" class="btn btn-primary btn-sm" data-hfix-neg="OFFSET" data-nloc="${n.loc}" data-ncode="${E.escapeHtml(n.code)}" data-nlot="${E.escapeHtml(n.lotNo)}" data-nqty="${n.qty}">⚖️ 對沖</button>` : ''}
                    <button type="button" class="btn btn-outline btn-sm" data-hfix-neg="ZERO" data-nloc="${n.loc}" data-ncode="${E.escapeHtml(n.code)}" data-nlot="${E.escapeHtml(n.lotNo)}" data-nqty="${n.qty}">⚖️ 補平</button>
                  </td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>
      </div>` : ''}

      ${h.pendingCompRows.length > 0 ? `
      <div class="card health-section-card sev-info">
        <h4 style="margin:0 0 8px;">🔵 零組件未扣（${h.pendingCompRows.length}）</h4>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>PO#LINE</th><th>成品（批號）</th><th>待扣</th><th>操作</th></tr></thead>
            <tbody>
              ${h.pendingCompRows.map(p => `
                <tr>
                  <td><strong>${E.escapeHtml(getOrderNo(p.sc))}${p.sc.poLine ? '#' + E.escapeHtml(p.sc.poLine) : ''}</strong></td>
                  <td><strong>${E.escapeHtml(p.row.itemCode)}</strong>（<code>${E.escapeHtml(p.row.lotNo || '--')}</code>）</td>
                  <td><span class="badge badge-yellow">未扣 ${p.pendingCount} 件</span></td>
                  <td style="white-space:nowrap;">
                    <button type="button" class="btn btn-danger btn-sm" data-hfix-comp-sid="${E.escapeHtml(p.sc.schedId)}" data-hfix-comp-idx="${p.rowIdx}">📉 補扣</button>
                    <button type="button" class="btn btn-outline btn-sm btn-icon-sq" data-hfix-open="${E.escapeHtml(p.sc.schedId)}" data-hfix-exp="${E.escapeHtml(p.sc.schedId + '__' + p.rowIdx)}" title="查看詳情">🔍</button>
                  </td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>
      </div>` : ''}`;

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
    box.querySelectorAll('[data-hfix-typo-ok-a]').forEach(b => {
      b.addEventListener('click', () => handleToggleIgnoreTypoPair(b.dataset.hfixTypoOkA, b.dataset.hfixTypoOkB, true));
    });
    box.querySelectorAll('[data-hfix-typo-restore-a]').forEach(b => {
      b.addEventListener('click', () => handleToggleIgnoreTypoPair(b.dataset.hfixTypoRestoreA, b.dataset.hfixTypoRestoreB, false));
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
            <thead><tr><th>燈號</th><th>PO 單號 / 接單日</th><th>品項分批明細</th><th>最早出貨日</th><th class="num">已出 / 總數</th><th style="text-align:center;">詳情 / 修改</th></tr></thead>
            <tbody id="admin-sched-tbody"></tbody>
          </table>
        </div>
      </div>`;

    box.querySelector('#btn-adm-sched-excel').addEventListener('click', () => openExcelImportModal('SCHEDULE'));
    box.querySelector('#btn-adm-sched-new').addEventListener('click', () => openCreateOrderModal());
    box.querySelectorAll('[data-scfilter]').forEach(btn => {
      btn.addEventListener('click', () => {
        CState.schedViewFilter = btn.dataset.scfilter;
        box.querySelectorAll('[data-scfilter]').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        renderAdminSchedulesTable();
      });
    });

    renderAdminSchedulesTable();
  }

  function renderAdminSchedulesTable() {
    const tbody = document.getElementById('admin-sched-tbody');
    if (!tbody) return;
    const allGroups = getGroupedOrderPacks();
    const filter = CState.schedViewFilter || 'OPEN';
    const groups = allGroups.filter(g => filter === 'ALL' ? true : (filter === 'CLOSED' ? g.isClosed : !g.isClosed));
    const lightIco = { GREEN: '🟢', YELLOW: '🟡', RED: '🔴', ISSUE: '⚠️', CLOSED: '✅' };

    if (groups.length === 0) {
      tbody.innerHTML = `<tr><td colspan="6" class="empty-state">無排程</td></tr>`;
      return;
    }

    tbody.innerHTML = groups.map(g => {
      const firstSid = g.lines[0].sc.schedId;
      const linesBrief = g.lines.map(({ sc, info }) => {
        const inv = sc.invoiceNo ? ` [${sc.invoiceNo}]` : '';
        return `<div style="font-size:0.82rem; margin:2px 0;">${lightIco[info.light] || ''} <strong>${E.escapeHtml(sc.itemCode)}</strong>×${E.roundQty(Number(sc.qty) || 0)}${E.escapeHtml(inv)} <span class="muted">(${E.escapeHtml(sc.dueDate || '待排期')})</span></div>`;
      }).join('');

      return `
        <tr>
          <td>${lightIco[g.light] || '⚪'}</td>
          <td><strong>${E.escapeHtml(g.orderNo)}</strong><div class="muted" style="font-size:0.76rem;">接單：${E.escapeHtml(g.orderDate || '--')} ｜ P${g.priority}</div></td>
          <td>${linesBrief}</td>
          <td><strong>${E.escapeHtml(g.earliestDue)}</strong></td>
          <td class="num"><strong>${g.totalShipped}</strong> / ${g.totalQty}</td>
          <td style="text-align:center; white-space:nowrap;">
            <button type="button" class="btn btn-outline btn-sm btn-icon-sq" data-adm-detail="${E.escapeHtml(firstSid)}" title="查看詳情">🔍</button>
            <button type="button" class="btn btn-outline btn-sm btn-icon-sq" data-adm-edit="${E.escapeHtml(g.orderNo)}" title="修改訂單">✏️</button>
          </td>
        </tr>`;
    }).join('');

    tbody.querySelectorAll('[data-adm-detail]').forEach(b => b.addEventListener('click', () => openOrderDetailModal(b.dataset.admDetail)));
    tbody.querySelectorAll('[data-adm-edit]').forEach(b => b.addEventListener('click', () => openEditOrderModal(b.dataset.admEdit)));
  }

  function openCreateOrderModal() {
    if (!S.auth.isAuthorized || S.auth.role !== 'admin') return E.showToast('權限不足', 'error');
    const itemOpts = buildItemOptionsHtml(null, '', 'DUAL');
    const wrap = document.createElement('div');
    wrap.className = 'wms-modal-backdrop';
    wrap.innerHTML = `
      <div class="wms-modal wide">
        <div style="display:flex; justify-content:space-between; align-items:center;">
          <h3 style="margin:0;">＋ 新增排程</h3>
          <button type="button" class="btn btn-outline btn-sm" id="co-close-x">✕</button>
        </div>
        <div class="form-row-3" style="margin-top:10px;">
          <div><label>PO 訂單編號</label><input type="text" id="co-po" class="input" placeholder="如：4540168685" required /></div>
          <div><label>接單日期</label><input type="date" id="co-odate" class="input" value="${localTodayStr(0)}" /></div>
          <div><label>優先權</label><input type="number" id="co-pri" class="input" min="1" max="99" value="1" /></div>
        </div>
        <div class="order-lines-box">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
            <strong style="font-size:0.86rem;">分批（型號 / LINE / 總數 / 本批 / INV / 出貨日）</strong>
            <button type="button" class="btn btn-outline btn-sm" id="co-add-line">＋ 新增一列</button>
          </div>
          <div id="co-lines"></div>
        </div>
        <div class="form-row"><label>備註</label><input type="text" id="co-note" class="input" /></div>
        <div class="wms-modal-actions">
          <button type="button" class="btn btn-outline" id="co-cancel">取消</button>
          <button type="button" class="btn btn-primary" id="co-save">💾 建立排程</button>
        </div>
      </div>`;

    document.body.appendChild(wrap);
    const linesWrap = wrap.querySelector('#co-lines');
    const addLine = () => {
      const idx = linesWrap.children.length + 1;
      const row = document.createElement('div');
      row.className = 'order-line-row';
      row.innerHTML = `
        <select class="input co-item">${itemOpts}</select>
        <input type="text" class="input co-line" value="${idx}" placeholder="LINE" />
        <input type="number" class="input co-poqty" min="1" value="50" placeholder="訂單總數" />
        <input type="number" class="input co-qty" min="1" value="50" placeholder="本批數" />
        <input type="text" class="input co-inv" placeholder="INVOICE" />
        <input type="date" class="input co-due" value="${localTodayStr(7)}" />
        <button type="button" class="btn btn-danger btn-sm co-del">✕</button>`;
      row.querySelector('.co-del').addEventListener('click', () => { if (linesWrap.children.length > 1) row.remove(); });
      linesWrap.appendChild(row);
      scanAndEnhanceAllControls(row);
    };
    addLine();
    wrap.querySelector('#co-add-line').addEventListener('click', addLine);
    scanAndEnhanceAllControls(wrap);

    const close = () => wrap.remove();
    wrap.querySelector('#co-close-x').addEventListener('click', close);
    wrap.querySelector('#co-cancel').addEventListener('click', close);

    wrap.querySelector('#co-save').addEventListener('click', async () => {
      if (!resolveAllCalcInputs(wrap)) return;
      const po = wrap.querySelector('#co-po').value.trim();
      if (!po) return E.showToast('請輸入 PO 訂單編號', 'error');
      const odate = wrap.querySelector('#co-odate').value || '';
      const pri = Math.max(1, parseInt(wrap.querySelector('#co-pri').value, 10) || 1);
      const note = wrap.querySelector('#co-note').value.trim();
      const ts = serverNow(), updates = {};
      const reserved = new Set(Object.keys(S.schedules || {}));
      let cnt = 0;

      for (const rEl of linesWrap.querySelectorAll('.order-line-row')) {
        const code = rEl.querySelector('.co-item').value;
        const lineStr = rEl.querySelector('.co-line').value.trim() || String(cnt + 1);
        const poQty = E.roundQty(parseNumOrExpr(rEl.querySelector('.co-poqty').value, 0));
        const qty = E.roundQty(parseNumOrExpr(rEl.querySelector('.co-qty').value, 0));
        const inv = rEl.querySelector('.co-inv').value.trim();
        const due = rEl.querySelector('.co-due').value || '待排期';
        if (!code || qty <= 0) continue;

        const base = `${sanitizeFirebaseKey(po)}-L${sanitizeFirebaseKey(lineStr)}${inv ? '-' + sanitizeFirebaseKey(inv) : ''}`;
        let sid = base, dup = 2;
        while (reserved.has(sid)) sid = `${base}-${dup++}`;
        reserved.add(sid);

        const it = S.items[code] || {};
        updates[`public_view/schedules/${sid}`] = {
          schedId: sid, orderNo: po, poNumber: po, poLine: lineStr, lineNo: Number(lineStr) || (cnt + 1),
          invoiceNo: inv, orderDate: odate, poQty: poQty || qty, drawingNo: it.drawingNo || '', partNo: it.partNo || '',
          itemCode: code, qty, shippedQty: 0, dueDate: due, priority: pri, status: 'OPEN', note, updatedAt: ts
        };
        cnt++;
      }

      if (cnt === 0) return E.showToast('請至少填一筆', 'error');
      const logId = genId('LOGS'), qId = genId('QS');
      const logRec = { logId, action: 'SCHED_CREATE', refTxId: po, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: po, reason: `新增排程 ${po}（${cnt} 筆）`, serverTime: ts };
      updates[`private_console/audit_logs/${logId}`] = logRec;
      updates[`private_console/sync_queue/${qId}`] = logRec;
      updates['private_console/sync_flags/mirrorDirty'] = true;

      try {
        await commitMultiPath(updates);
        close();
        E.showToast(`已建立訂單 ${po}（${cnt} 筆分批）`, 'success');
      } catch (err) { E.showToast('建立失敗：' + err.message, 'error'); }
    });
  }

  function openEditOrderModal(orderNo) {
    if (!S.auth.isAuthorized || S.auth.role !== 'admin') return E.showToast('權限不足', 'error');
    const lines = Object.values(S.schedules || {})
      .filter(s => s && getOrderNo(s) === orderNo)
      .sort((a, b) => (Number(a.lineNo || a.poLine || 99) - Number(b.lineNo || b.poLine || 99)));
    if (lines.length === 0) return E.showToast('找不到此訂單', 'error');

    const first = lines[0];
    const itemOpts = buildItemOptionsHtml(null, '', 'DUAL');
    const wrap = document.createElement('div');
    wrap.className = 'wms-modal-backdrop';
    wrap.innerHTML = `
      <div class="wms-modal wide">
        <div style="display:flex; justify-content:space-between; align-items:center;">
          <h3 style="margin:0;">✏️ 修改訂單：${E.escapeHtml(orderNo)}</h3>
          <button type="button" class="btn btn-outline btn-sm" id="eo-close-x">✕</button>
        </div>
        <div class="form-row-3" style="margin-top:10px;">
          <div><label>接單日期</label><input type="date" id="eo-odate" class="input" value="${E.escapeHtml(first.orderDate || '')}" /></div>
          <div><label>優先權</label><input type="number" id="eo-pri" class="input" min="1" max="99" value="${Number(first.priority) || 1}" /></div>
          <div><label>備註</label><input type="text" id="eo-note" class="input" value="${E.escapeHtml(first.note || '')}" /></div>
        </div>
        <div class="order-lines-box">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
            <strong style="font-size:0.84rem;">型號 / LINE / 本批數 / 已出數 / INVOICE / 出貨日 / 狀態</strong>
            <button type="button" class="btn btn-outline btn-sm" id="eo-add-line">＋ 新增分批</button>
          </div>
          <div id="eo-lines"></div>
        </div>
        <div style="padding:8px 10px; background:#eff6ff; border:1px solid #bfdbfe; border-radius:8px; margin-bottom:8px;">
          <label style="display:inline-flex; align-items:center; gap:7px; font-size:0.84rem; font-weight:700; color:#1e3a8a; cursor:pointer; margin:0;">
            <input type="checkbox" id="eo-deduct-closed" checked />
            改已出貨時自動扣帳
          </label>
        </div>
        <div class="wms-modal-actions">
          <button type="button" class="btn btn-outline" id="eo-cancel">取消</button>
          <button type="button" class="btn btn-primary" id="eo-save">💾 儲存修改</button>
        </div>
      </div>`;

    document.body.appendChild(wrap);
    const linesWrap = wrap.querySelector('#eo-lines');
    const deletedSids = new Set();

    const appendRow = (sc = null) => {
      const boxRow = document.createElement('div');
      boxRow.className = 'eo-line-wrap';
      boxRow.dataset.sid = sc ? sc.schedId : '';
      const curSt = sc ? (sc.status === 'CLOSED' || sc.status === 'AUTO_CLOSED' ? 'CLOSED' : (sc.issueFlag ? 'ISSUE' : 'OPEN')) : 'OPEN';
      boxRow.innerHTML = `
        <div class="order-line-row edit-mode">
          <select class="input eo-item">${itemOpts}</select>
          <input type="text" class="input eo-line" value="${E.escapeHtml(sc ? (sc.poLine || sc.lineNo || '') : (linesWrap.children.length + 1))}" placeholder="LINE" />
          <input type="number" class="input eo-qty" min="0.0001" step="0.0001" value="${sc ? (Number(sc.qty) || 0) : 50}" placeholder="本批數" />
          <input type="number" class="input eo-ship" min="0" step="0.0001" value="${sc ? (Number(sc.shippedQty) || 0) : 0}" placeholder="已出數" />
          <input type="text" class="input eo-inv" value="${E.escapeHtml(sc ? (sc.invoiceNo || '') : '')}" placeholder="INVOICE" />
          <input type="date" class="input eo-due" value="${sc && /^\d{4}-\d{2}-\d{2}$/.test(sc.dueDate || '') ? sc.dueDate : ''}" />
          <select class="input eo-status" data-no-search="1">
            <option value="OPEN" ${curSt === 'OPEN' ? 'selected' : ''}>待出貨</option>
            <option value="CLOSED" ${curSt === 'CLOSED' ? 'selected' : ''}>✅ 已出貨</option>
            <option value="ISSUE" ${curSt === 'ISSUE' ? 'selected' : ''}>⚠️ 異常</option>
          </select>
          <button type="button" class="btn btn-danger btn-sm eo-del" title="刪除此分批">✕</button>
        </div>
        <div class="eo-issue-row ${curSt === 'ISSUE' ? '' : 'hidden'}" style="margin:-4px 0 8px;">
          <input type="text" class="input eo-issue-reason" value="${E.escapeHtml(sc ? (sc.issueReason || '') : '')}" placeholder="異常原因" style="border-color:#fca5a5; background:#fef2f2;" />
        </div>`;

      const sel = boxRow.querySelector('.eo-item');
      if (sc && selectHasValue(sel, sc.itemCode)) sel.value = sc.itemCode;
      const stSel = boxRow.querySelector('.eo-status');
      const issueRow = boxRow.querySelector('.eo-issue-row');
      stSel.addEventListener('change', () => {
        issueRow.classList.toggle('hidden', stSel.value !== 'ISSUE');
        if (stSel.value === 'ISSUE') boxRow.querySelector('.eo-issue-reason').focus();
      });
      boxRow.querySelector('.eo-del').addEventListener('click', () => {
        if (sc && sc.schedId) deletedSids.add(sc.schedId);
        boxRow.remove();
      });
      linesWrap.appendChild(boxRow);
      scanAndEnhanceAllControls(boxRow);
    };

    lines.forEach(appendRow);
    wrap.querySelector('#eo-add-line').addEventListener('click', () => appendRow(null));
    scanAndEnhanceAllControls(wrap);

    const close = () => wrap.remove();
    wrap.querySelector('#eo-close-x').addEventListener('click', close);
    wrap.querySelector('#eo-cancel').addEventListener('click', close);

    wrap.querySelector('#eo-save').addEventListener('click', async () => {
      if (!resolveAllCalcInputs(wrap)) return;
      const odate = wrap.querySelector('#eo-odate').value || '';
      const pri = Math.max(1, parseInt(wrap.querySelector('#eo-pri').value, 10) || 1);
      const note = wrap.querySelector('#eo-note').value.trim();
      const autoDeductClosed = Boolean(wrap.querySelector('#eo-deduct-closed') && wrap.querySelector('#eo-deduct-closed').checked);
      const ts = serverNow(), updates = {};
      const reserved = new Set(Object.keys(S.schedules || {}));
      const allocSnap = computeGlobalOrderMaterialAllocations(false);

      ensureIndexes();
      const whNonExcelPool = {};
      const flPool = {};
      Idx.whLotsByItem.forEach((arr, c) => {
        const list = arr.filter(x => x.qty > 0.0001 && !isWhExcelSyncedLot(c, x.lotNo)).map(x => ({ lotNo: x.lotNo, qty: x.qty }));
        if (list.length) whNonExcelPool[c] = list;
      });
      Idx.flLotsByItem.forEach((arr, c) => {
        const list = arr.filter(x => x.qty > 0.0001).map(x => ({ lotNo: x.lotNo, qty: x.qty }));
        if (list.length) flPool[c] = list;
      });

      deletedSids.forEach(sid => { updates[`public_view/schedules/${sid}`] = null; });

      for (const rEl of linesWrap.querySelectorAll('.eo-line-wrap')) {
        const oldSid = rEl.dataset.sid;
        const oldSc = oldSid ? (S.schedules[oldSid] || {}) : null;
        const oldStatusU = String((oldSc && oldSc.status) || 'OPEN').toUpperCase();
        const code = rEl.querySelector('.eo-item').value;
        const lineStr = rEl.querySelector('.eo-line').value.trim();
        const qty = E.roundQty(parseNumOrExpr(rEl.querySelector('.eo-qty').value, 0));
        let shipped = E.roundQty(parseNumOrExpr(rEl.querySelector('.eo-ship').value, 0));
        const inv = rEl.querySelector('.eo-inv').value.trim();
        const due = rEl.querySelector('.eo-due').value || '待排期';
        const st = rEl.querySelector('.eo-status').value;
        const issueReasonVal = (rEl.querySelector('.eo-issue-reason') || {}).value ? rEl.querySelector('.eo-issue-reason').value.trim() : '';
        if (!code || qty <= 0) continue;

        let sid = oldSid;
        if (!sid) {
          const base = `${sanitizeFirebaseKey(orderNo)}-L${sanitizeFirebaseKey(lineStr || '1')}${inv ? '-' + sanitizeFirebaseKey(inv) : ''}`;
          sid = base; let dup = 2;
          while (reserved.has(sid)) sid = `${base}-${dup++}`;
          reserved.add(sid);
        }

        const prevShip = oldSc ? E.roundQty(Number(oldSc.shippedQty) || 0) : 0;
        if (st === 'CLOSED' && shipped < qty) shipped = qty;
        const it = S.items[code] || {};
        const nextRec = {
          ...(oldSc || {}),
          schedId: sid, orderNo, poNumber: orderNo, poLine: lineStr, lineNo: Number(lineStr) || 1,
          invoiceNo: inv, orderDate: odate, poQty: (oldSc && oldSc.poQty) || qty,
          drawingNo: it.drawingNo || (oldSc && oldSc.drawingNo) || '',
          partNo: it.partNo || (oldSc && oldSc.partNo) || '',
          itemCode: code, qty, shippedQty: shipped, dueDate: due, priority: pri,
          status: st, issueFlag: st === 'ISSUE', issueReason: st === 'ISSUE' ? (issueReasonVal || '異常') : '', issueBy: st === 'ISSUE' ? (oldSc && oldSc.issueBy || S.auth.alias) : '', note, updatedAt: ts
        };

        if (st === 'CLOSED') {
          nextRec.closeType = nextRec.closeType || 'MANUAL_ADMIN';
          nextRec.preCloseShippedQty = nextRec.preCloseShippedQty != null ? nextRec.preCloseShippedQty : prevShip;
          nextRec.closedAt = nextRec.closedAt || ts;
          nextRec.closedReason = nextRec.closedReason || '主控台手動結案留存';
          delete nextRec.reopenedAt;
          delete nextRec.reopenedReason;
          if (!Array.isArray(nextRec.materialBreakdown) || nextRec.materialBreakdown.length === 0) {
            const pack = oldSid ? allocSnap[oldSid] : null;
            if (pack && pack.rows && pack.rows.length) {
              nextRec.materialBreakdown = pack.rows;
              nextRec.fgUsedSnapshot = pack.fgUsed || 0;
              nextRec.needProduceSnapshot = pack.needProduce || 0;
              nextRec.snapshotAt = ts;
              nextRec.snapshotSource = 'FIFO_AUTO_CLOSE';
            }
          }

          if (autoDeductClosed && oldStatusU !== 'CLOSED' && oldStatusU !== 'AUTO_CLOSED') {
            const linkedOut = getOutboundQtyForSched(sid);
            let needOut = E.roundQty(Math.max(0, qty - linkedOut));
            let subIdx = 0;
            const consumePool = (poolArr, loc) => {
              for (const l of (poolArr || [])) {
                if (needOut <= 0.0001) break;
                if (l.qty <= 0.0001) continue;
                const take = E.roundQty(Math.min(l.qty, needOut));
                l.qty = E.roundQty(l.qty - take);
                needOut = E.roundQty(needOut - take);
                subIdx++;
                const outTxId = `${genId('MOUT')}${subIdx > 1 ? '-' + subIdx : ''}`;
                const outLogId = genId('LOGMO');
                const outQId = genId('QMO');
                const outTx = {
                  txId: outTxId, txType: 'OUTBOUND', location: loc, status: 'ACTIVE',
                  txDate: (/^\d{4}-\d{2}-\d{2}$/.test(due) ? due : localTodayStr(0)),
                  itemCode: code, goodQty: take, scrapQty: 0, reworkQty: 0, lotNo: l.lotNo,
                  schedId: sid, poNumber: orderNo, poLine: lineStr, invoiceNo: inv,
                  consumedLots: [], source: 'MANUAL_ADMIN_CLOSE_OUTBOUND', operatorAlias: S.auth.alias, createdAt: ts
                };
                const outAudit = {
                  logId: outLogId, action: 'TX_CREATE', refTxId: outTxId, operatorEmail: S.auth.email, operatorAlias: S.auth.alias,
                  customerOrTarget: `PO:${orderNo}`, reason: `主控台結案同步扣帳（批號:${l.lotNo}）`, serverTime: ts
                };
                updates[`public_view/transactions/${outTxId}`] = outTx;
                updates[`private_console/audit_logs/${outLogId}`] = outAudit;
                updates[`private_console/sync_queue/${outQId}`] = { ...outAudit, tx: outTx };
              }
            };
            consumePool(whNonExcelPool[code], 'WH');
          }
        } else if (st === 'OPEN' && (oldStatusU === 'CLOSED' || oldStatusU === 'AUTO_CLOSED')) {
          nextRec.reopenedAt = ts;
          nextRec.reopenedReason = '主控台手動重開';
          delete nextRec.closeType;
          delete nextRec.closedAt;
          delete nextRec.closedReason;
          if (!nextRec.manualOverride) {
            delete nextRec.materialBreakdown;
            delete nextRec.fgUsedSnapshot;
            delete nextRec.needProduceSnapshot;
            delete nextRec.snapshotSource;
          }
        }
        updates[`public_view/schedules/${sid}`] = nextRec;
      }

      const logId = genId('LOGS'), qId = genId('QS');
      const logRec = { logId, action: 'SCHED_EDIT', refTxId: orderNo, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: orderNo, reason: `修改訂單排程 ${orderNo}`, serverTime: ts };
      updates[`private_console/audit_logs/${logId}`] = logRec;
      updates[`private_console/sync_queue/${qId}`] = logRec;
      updates['private_console/sync_flags/mirrorDirty'] = true;

      try {
        await commitMultiPath(updates);
        close();
        E.showToast(`已更新訂單 ${orderNo}`, 'success');
      } catch (err) { E.showToast('更新失敗：' + err.message, 'error'); }
    });
  }

  /* ---------- 4.3 主控台：歷史舊出貨資料建檔（分批顯示＋防抖搜尋） ---------- */
  function renderAdminHistoryTable() {
    const listTbody = document.getElementById('ah-list-tbody');
    if (!listTbody) return;
    const kw = (CState.histSearchKw || '').trim();
    const mode = CState.histFilterMode || 'ALL_CLOSED';
    const list = Object.values(S.schedules || {})
      .filter(sc => {
        if (!sc) return false;
        const isClosed = sc.status === 'CLOSED' || sc.status === 'AUTO_CLOSED';
        if (!isClosed) return false;
        if (mode === 'HIST' && sc.source !== 'HIST_MANUAL' && sc.snapshotSource !== 'MANUAL_HIST') return false;
        if (kw) {
          const mbTxt = (sc.materialBreakdown || []).map(r => `${r.itemCode} ${r.lotNo} ${(r.components || []).map(c => `${c.itemCode} ${c.lotNo} ${c.sourceNote || ''}`).join(' ')}`).join(' ');
          const hay = `${sc.schedId} ${getOrderNo(sc)} ${sc.poLine || ''} ${sc.invoiceNo || ''} ${sc.itemCode} ${sc.dueDate || ''} ${sc.note || ''} ${mbTxt}`;
          if (!matchMultiKeywords(hay, kw)) return false;
        }
        return true;
      })
      .sort((a, b) => String(b.dueDate || '0000').localeCompare(String(a.dueDate || '0000')) || (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));

    if (list.length === 0) {
      listTbody.innerHTML = `<tr><td colspan="6" class="empty-state">無紀錄</td></tr>`;
      return;
    }

    const limit = CState.histLimit || 80;
    const slice = list.slice(0, limit);
    const moreRow = list.length > limit
      ? `<tr class="load-more-row"><td colspan="6"><button type="button" class="btn btn-outline btn-sm" id="btn-ah-more">更多（+${list.length - limit}）</button></td></tr>`
      : '';

    listTbody.innerHTML = slice.map(sc => {
      const mb = Array.isArray(sc.materialBreakdown) ? sc.materialBreakdown : [];
      const lotSummary = mb.length ? mb.map(r => r.lotNo).join('、') : '--';
      const compCount = mb.reduce((acc, r) => acc + (Array.isArray(r.components) ? r.components.length : 0), 0);
      return `
        <tr>
          <td><strong>${E.escapeHtml(sc.dueDate || '--')}</strong></td>
          <td><strong>${E.escapeHtml(getOrderNo(sc))}${sc.poLine ? '#' + E.escapeHtml(sc.poLine) : ''}</strong>${sc.invoiceNo ? `<div><span class="badge badge-blue">${E.escapeHtml(sc.invoiceNo)}</span></div>` : ''}</td>
          <td><strong>${E.escapeHtml(sc.itemCode)}</strong><div class="muted" style="font-size:0.78rem;">批號：${E.escapeHtml(lotSummary)}</div></td>
          <td class="num"><strong>${E.roundQty(Number(sc.qty) || 0)}</strong></td>
          <td>${compCount > 0 ? `<span class="badge badge-green">已鎖定 ${compCount} 件</span>` : `<span class="muted">點檢視</span>`}</td>
          <td style="white-space:nowrap; text-align:center;">
            <button type="button" class="btn btn-outline btn-sm btn-icon-sq" data-ah-view="${E.escapeHtml(sc.schedId)}" title="查看詳情">🔍</button>
            <button type="button" class="btn btn-outline btn-sm btn-icon-sq" data-ah-edit="${E.escapeHtml(sc.schedId)}" title="修改">✏️</button>
            ${sc.source === 'HIST_MANUAL' ? `<button type="button" class="btn btn-danger btn-sm btn-icon-sq" data-ah-del="${E.escapeHtml(sc.schedId)}" title="刪除">🗑️</button>` : ''}
          </td>
        </tr>`;
    }).join('') + moreRow;

    const box = document.getElementById('admin-sub-body');
    listTbody.querySelectorAll('[data-ah-view]').forEach(b => b.addEventListener('click', () => openOrderDetailModal(b.dataset.ahView)));
    listTbody.querySelectorAll('[data-ah-edit]').forEach(b => b.addEventListener('click', () => {
      CState.histEditSchedId = b.dataset.ahEdit;
      CState.adminHistFormOpen = true;
      if (box) {
        renderAdminHistory(box);
        box.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }));
    listTbody.querySelectorAll('[data-ah-del]').forEach(b => b.addEventListener('click', async () => {
      const sid = b.dataset.ahDel;
      if (!confirm(`刪除舊單 ${sid}？`)) return;
      const ts = serverNow(), logId = genId('LOGH'), qId = genId('QH');
      const audit = { logId, action: 'HIST_DELETE', refTxId: sid, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: sid, reason: '刪除手動補登之歷史舊出貨紀錄', serverTime: ts };
      await commitMultiPath({
        [`public_view/schedules/${sid}`]: null,
        [`private_console/audit_logs/${logId}`]: audit,
        [`private_console/sync_queue/${qId}`]: audit,
        'private_console/sync_flags/mirrorDirty': true
      });
      if (CState.histEditSchedId === sid) CState.histEditSchedId = null;
      E.showToast('已刪除', 'success');
      if (box) renderAdminHistory(box);
    }));
    const moreBtn = listTbody.querySelector('#btn-ah-more');
    if (moreBtn) {
      moreBtn.addEventListener('click', () => {
        CState.histLimit = limit + 100;
        renderAdminHistoryTable();
      });
    }
  }

  function renderAdminHistory(box) {
    const editSid = CState.histEditSchedId || '';
    const editSc = editSid ? (S.schedules && S.schedules[editSid]) : null;
    const editMb = editSc && Array.isArray(editSc.materialBreakdown) ? editSc.materialBreakdown : [];
    const firstRow = editMb[0] || null;
    const extraRows = editMb.length > 1 ? editMb.slice(1) : [];

    const showForm = Boolean(editSc || CState.adminHistFormOpen);
    const itemOpts = buildItemOptionsHtml(null, editSc ? editSc.itemCode : '', 'DUAL');
    const compItemOpts = buildItemOptionsHtml(null, '', 'DUAL');

    box.innerHTML = `
      <div class="card ${showForm ? '' : 'hidden'}" id="ah-form-card" style="margin-bottom:14px; border:${editSc ? '2px solid #f59e0b' : '1px solid var(--border)'};">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:8px;">
          <h4 style="margin:0;">${editSc ? `✏️ 修改舊單：${E.escapeHtml(getOrderNo(editSc))} (${E.escapeHtml(editSc.itemCode)})` : '📜 補登舊單'}</h4>
          <button type="button" class="btn btn-outline btn-sm" id="ah-cancel-edit">${editSc ? '取消' : '收合'}</button>
        </div>

        ${extraRows.length > 0 ? `<div class="yellow-callout">提醒：僅改第 1 批（餘 ${extraRows.length} 批保留），全改請點下方「檢視」。</div>` : ''}

        <form id="form-admin-history">
          <div class="form-row-4">
            <div><label>PO 訂單號碼 *</label><input type="text" id="ah-po" class="input" value="${E.escapeHtml(editSc ? getOrderNo(editSc) : '')}" placeholder="如：4540151234" required /></div>
            <div><label>PO LINE</label><input type="text" id="ah-line" class="input" value="${E.escapeHtml(editSc ? (editSc.poLine || '') : '1')}" placeholder="如：1" /></div>
            <div><label>INVOICE</label><input type="text" id="ah-inv" class="input" value="${E.escapeHtml(editSc ? (editSc.invoiceNo || '') : '')}" placeholder="如：26-EX-088" /></div>
            <div><label>出貨日期 *</label><input type="date" id="ah-due" class="input" value="${E.escapeHtml(editSc && /^\d{4}-\d{2}-\d{2}$/.test(editSc.dueDate || '') ? editSc.dueDate : localTodayStr(0))}" required /></div>
          </div>

          <div class="form-row-4">
            <div><label>出貨成品型號 *</label><select id="ah-item" class="input" required>${itemOpts}</select></div>
            <div><label>出貨數量 *</label><input type="number" id="ah-qty" class="input" min="0.0001" step="0.0001" value="${editSc ? E.roundQty(Number(editSc.qty) || 1) : 1}" required /></div>
            <div><label>成品批號 *</label><div id="ah-lot-slot"></div></div>
            <div><label>產出 / 進貨日</label><input type="text" id="ah-indate" class="input" value="${E.escapeHtml(firstRow ? (firstRow.inDate || '') : '')}" placeholder="YYYY-MM-DD" /></div>
          </div>

          <div class="form-row-3">
            <div><label>接單日期</label><input type="date" id="ah-odate" class="input" value="${E.escapeHtml(editSc ? (editSc.orderDate || '') : '')}" /></div>
            <div><label>來源 / 備註</label><input type="text" id="ah-self-src" class="input" value="${E.escapeHtml(firstRow ? (firstRow.sourceNote || '') : '')}" placeholder="如：現場組裝、廠商外購" /></div>
            <div><label>訂單備註</label><input type="text" id="ah-note" class="input" value="${E.escapeHtml(editSc ? (editSc.note || '') : '')}" /></div>
          </div>

          <div class="order-lines-box">
            <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:8px;">
              <strong style="font-size:0.85rem;">🔩 零組件（型號 / 批號 / 日期 / 來源 / 用量）</strong>
              <div style="display:flex; gap:6px; flex-wrap:wrap;">
                <button type="button" class="btn btn-outline btn-sm" id="btn-ah-from-bom">🧩 帶入 BOM</button>
                <button type="button" class="btn btn-outline btn-sm" id="btn-ah-add-comp">＋ 新增</button>
              </div>
            </div>
            <div id="ah-comps-wrap"></div>
          </div>

          <button type="submit" class="btn btn-primary btn-block">💾 儲存</button>
        </form>
      </div>

      <div class="card">
        <div class="filter-bar" style="margin-bottom:10px;">
          <input type="text" id="ah-search" class="input" value="${E.escapeHtml(CState.histSearchKw || '')}" placeholder="🔍 搜尋..." autocomplete="off" style="min-width:220px; flex:1 1 240px;" />
          <div class="chip-group">
            <button type="button" class="chip ${(CState.histFilterMode || 'ALL_CLOSED') === 'ALL_CLOSED' ? 'active' : ''}" data-hmode="ALL_CLOSED">全部</button>
            <button type="button" class="chip ${CState.histFilterMode === 'HIST' ? 'active' : ''}" data-hmode="HIST">補登舊單</button>
          </div>
          <button type="button" class="btn btn-primary btn-sm" id="btn-ah-toggle-form">${showForm ? '收合表單' : '＋ 補登舊單'}</button>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>出貨日</th>
                <th>PO#LINE / INVOICE</th>
                <th>出貨成品（批號）</th>
                <th class="num">出貨數</th>
                <th>零組件明細</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody id="ah-list-tbody"></tbody>
          </table>
        </div>
      </div>`;

    const itemSel = box.querySelector('#ah-item');
    const qtyInp = box.querySelector('#ah-qty');
    const inDateInp = box.querySelector('#ah-indate');
    const selfSrcInp = box.querySelector('#ah-self-src');
    const compsWrap = box.querySelector('#ah-comps-wrap');

    const lotCombo = mountSearchCombo(box.querySelector('#ah-lot-slot'), {
      allowCustom: true, required: true,
      value: firstRow ? (firstRow.lotNo || '') : '',
      placeholder: '選擇或輸入批號',
      options: getSmartLotOptions(itemSel.value, 'WH', true),
      onChange: (val) => {
        const info = findInboundInfoForLot(itemSel.value, val);
        if (info) {
          if (!inDateInp.value && info.inDate && info.inDate !== '--') inDateInp.value = info.inDate;
          if (!selfSrcInp.value && info.sourceText) selfSrcInp.value = `${info.typeLabel}｜${info.sourceText}`;
        }
      }
    });
    itemSel.addEventListener('change', () => lotCombo.setOptions(getSmartLotOptions(itemSel.value, 'WH', true)));

    const appendHistCompRow = (c = null) => {
      const rowEl = document.createElement('div');
      rowEl.className = 'comp-edit-row';
      rowEl.innerHTML = `
        <select class="input ahc-item">${compItemOpts}</select>
        <div class="ahc-lot-slot"></div>
        <input type="text" class="input ahc-date" value="${E.escapeHtml((c && c.inDate) || '')}" placeholder="進貨日" />
        <input type="text" class="input ahc-src" value="${E.escapeHtml((c && c.sourceNote) || '')}" placeholder="進貨廠商／來源" />
        <input type="number" class="input ahc-qty" min="0.0001" step="0.0001" value="${c ? c.qty : 1}" placeholder="用量" />
        <button type="button" class="btn btn-danger btn-sm ahc-del">✕</button>`;

      const cSel = rowEl.querySelector('.ahc-item');
      const cDate = rowEl.querySelector('.ahc-date');
      const cSrc = rowEl.querySelector('.ahc-src');
      if (c && c.itemCode && selectHasValue(cSel, c.itemCode)) cSel.value = c.itemCode;

      const cLotCombo = mountSearchCombo(rowEl.querySelector('.ahc-lot-slot'), {
        allowCustom: true, value: (c && c.lotNo) || '', placeholder: '選批號或手打',
        options: getSmartLotOptions(cSel.value, 'WH', true),
        onChange: (val) => {
          const info = findInboundInfoForLot(cSel.value, val);
          if (info) {
            if (info.inDate && info.inDate !== '--') cDate.value = info.inDate;
            if (info.sourceText) cSrc.value = `${info.typeLabel}｜${info.sourceText}`;
          }
        }
      });

      cSel.addEventListener('change', () => cLotCombo.setOptions(getSmartLotOptions(cSel.value, 'WH', true)));
      rowEl.querySelector('.ahc-del').addEventListener('click', () => rowEl.remove());
      compsWrap.appendChild(rowEl);
      scanAndEnhanceAllControls(rowEl);
    };

    if (firstRow && Array.isArray(firstRow.components) && firstRow.components.length) {
      firstRow.components.forEach(appendHistCompRow);
    }

    box.querySelector('#btn-ah-add-comp').addEventListener('click', () => appendHistCompRow(null));
    box.querySelector('#btn-ah-from-bom').addEventListener('click', () => {
      const code = itemSel.value;
      const bom = S.boms && S.boms[code];
      const bomSteps = getBomSteps(bom);
      if (!bomSteps.length) {
        return E.showToast(`${code} 無 BOM，請手動新增`, 'error');
      }
      const qBase = E.roundQty(parseNumOrExpr(qtyInp.value, 1));
      const map = {};
      bomSteps.forEach(st => {
        getStepInputs(st).forEach(inp => {
          if (inp.itemCode && Number(inp.qtyPerUnit) > 0) {
            map[inp.itemCode] = E.roundQty((map[inp.itemCode] || 0) + E.roundQty(qBase * Number(inp.qtyPerUnit)));
          }
        });
      });
      const keys = Object.keys(map);
      if (!keys.length) return E.showToast('此 BOM 無下階原料', 'error');
      compsWrap.innerHTML = '';
      keys.forEach(k => appendHistCompRow({ itemCode: k, lotNo: '', inDate: '', sourceNote: '', qty: map[k] }));
      E.showToast(`已帶入 ${keys.length} 項`, 'success');
    });

    const cancelEditBtn = box.querySelector('#ah-cancel-edit');
    if (cancelEditBtn) {
      cancelEditBtn.addEventListener('click', () => {
        CState.histEditSchedId = null;
        CState.adminHistFormOpen = false;
        renderAdminHistory(box);
      });
    }
    const toggleAhBtn = box.querySelector('#btn-ah-toggle-form');
    if (toggleAhBtn) {
      toggleAhBtn.addEventListener('click', () => {
        if (showForm) { CState.histEditSchedId = null; CState.adminHistFormOpen = false; }
        else { CState.adminHistFormOpen = true; }
        renderAdminHistory(box);
      });
    }

    box.querySelector('#form-admin-history').addEventListener('submit', async e => {
      e.preventDefault();
      if (!resolveAllCalcInputs(box)) return;
      const po = box.querySelector('#ah-po').value.trim();
      const lineStr = box.querySelector('#ah-line').value.trim() || '1';
      const inv = box.querySelector('#ah-inv').value.trim();
      const due = box.querySelector('#ah-due').value || localTodayStr(0);
      const code = itemSel.value;
      const qty = E.roundQty(parseNumOrExpr(qtyInp.value, 0));
      const lotNo = lotCombo.getValue();
      if (!po || !code || qty <= 0 || !lotNo) {
        return E.showToast('請填寫 PO、型號、數量與批號', 'error');
      }

      const compList = [];
      for (const rEl of compsWrap.querySelectorAll('.comp-edit-row')) {
        const cCode = rEl.querySelector('.ahc-item').value;
        const cLotInp = rEl.querySelector('.ahc-lot-slot .wms-combo-input');
        const cLot = cLotInp ? cLotInp.value.trim() : '';
        const cDate = rEl.querySelector('.ahc-date').value.trim() || '--';
        const cSrc = rEl.querySelector('.ahc-src').value.trim();
        const cQty = E.roundQty(parseNumOrExpr(rEl.querySelector('.ahc-qty').value, 0));
        if (cCode && cQty > 0) {
          compList.push({ itemCode: cCode, lotNo: cLot || '未填批號', inDate: cDate, sourceNote: cSrc, qty: cQty });
        }
      }

      const mainRow = {
        itemCode: code,
        lotNo,
        inDate: inDateInp.value.trim() || due,
        qty,
        role: 'FG_STOCK',
        sourceNote: selfSrcInp.value.trim(),
        components: compList
      };

      const ts = serverNow();
      let sid = editSid;
      if (!sid) {
        const base = `HIST-${sanitizeFirebaseKey(po)}-L${sanitizeFirebaseKey(lineStr)}${inv ? '-' + sanitizeFirebaseKey(inv) : ''}`;
        sid = base; let dup = 2;
        while (S.schedules && S.schedules[sid]) sid = `${base}-${dup++}`;
      }

      const it = S.items[code] || {};
      const rec = {
        ...(editSc || {}),
        schedId: sid,
        orderNo: po,
        poNumber: po,
        poLine: lineStr,
        lineNo: Number(lineStr) || 1,
        invoiceNo: inv,
        orderDate: box.querySelector('#ah-odate').value || '',
        poQty: (editSc && editSc.poQty) || qty,
        drawingNo: it.drawingNo || (editSc && editSc.drawingNo) || '',
        partNo: it.partNo || (editSc && editSc.partNo) || '',
        itemCode: code,
        qty,
        shippedQty: qty,
        preCloseShippedQty: qty,
        dueDate: due,
        priority: (editSc && editSc.priority) || 50,
        status: 'CLOSED',
        closeType: 'MANUAL_ADMIN',
        closedAt: (editSc && editSc.closedAt) || ts,
        closedReason: (editSc && editSc.closedReason) || '主控台補登歷史舊出貨',
        manualOverride: true,
        deductExempt: true,
        materialBreakdown: [mainRow, ...extraRows],
        snapshotAt: ts,
        snapshotSource: 'MANUAL_HIST',
        note: box.querySelector('#ah-note').value.trim(),
        source: (editSc && editSc.source) || 'HIST_MANUAL',
        updatedAt: ts
      };

      const logId = genId('LOGH'), qId = genId('QH');
      const audit = {
        logId, action: editSc ? 'HIST_EDIT' : 'HIST_CREATE', refTxId: sid,
        operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: po,
        reason: `${editSc ? '修改' : '補登'}歷史舊出貨 ${po}#${lineStr} ${code}×${qty}（含 ${compList.length} 件零組件，不動庫存）`,
        serverTime: ts
      };

      try {
        await commitMultiPath({
          [`public_view/schedules/${sid}`]: rec,
          [`private_console/audit_logs/${logId}`]: audit,
          [`private_console/sync_queue/${qId}`]: audit,
          'private_console/sync_flags/mirrorDirty': true
        });
        CState.histEditSchedId = null;
        CState.adminHistFormOpen = false;
        E.showToast(`已儲存舊單：${po}（${code} × ${qty}）`, 'success');
        renderAdminHistory(box);
      } catch (err) { E.showToast('儲存失敗：' + err.message, 'error'); }
    });

    const searchInp = box.querySelector('#ah-search');
    const debouncedAh = debounce(() => { CState.histLimit = 80; renderAdminHistoryTable(); }, 120);
    searchInp.addEventListener('input', () => { CState.histSearchKw = searchInp.value; debouncedAh(); });
    box.querySelectorAll('[data-hmode]').forEach(btn => {
      btn.addEventListener('click', () => {
        CState.histFilterMode = btn.dataset.hmode;
        CState.histLimit = 80;
        box.querySelectorAll('[data-hmode]').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        renderAdminHistoryTable();
      });
    });

    scanAndEnhanceAllControls(box);
    renderAdminHistoryTable();
  }

  /* ---------- 4.4 主控台：料號主檔 ---------- */
  const SEMI_RAW_SUFFIX = '-鑄胚';

  function buildSemiRawCode(semiCode) {
    const clean = sanitizeFirebaseKey(semiCode);
    if (!clean) return '';
    return clean.endsWith(SEMI_RAW_SUFFIX) ? clean : `${clean}${SEMI_RAW_SUFFIX}`;
  }

  function buildSemiRawRecord(semiRec, rawCode, ts) {
    const semiName = semiRec && semiRec.name && semiRec.name !== semiRec.code ? String(semiRec.name).trim() : '';
    const rawName = semiName
      ? (semiName.endsWith(SEMI_RAW_SUFFIX) ? semiName : `${semiName}${SEMI_RAW_SUFFIX}`)
      : rawCode;
    return {
      code: rawCode,
      name: rawName,
      type: 'RAW',
      unit: (semiRec && semiRec.unit) || '顆',
      partNo: '',
      drawingNo: '',
      whInitialQty: 0,
      initialQty: 0,
      safetyStock: E.roundQty(Number(semiRec && semiRec.safetyStock) || 20),
      note: `由半成品 ${semiRec ? semiRec.code : ''} 自動建立`,
      archived: false,
      updatedAt: ts
    };
  }

  function buildSemiDefaultBomRecord(semiCode, rawCode, qtyPerUnit, stepName, ts) {
    return {
      itemCode: semiCode,
      note: '自動建立',
      steps: [{
        seq: 1,
        stepName: String(stepName || '加工').trim() || '加工',
        scrapRate: 0,
        inputs: [{ itemCode: rawCode, qtyPerUnit: E.roundQty(Number(qtyPerUnit) || 1) }]
      }],
      updatedAt: ts
    };
  }

  function openBatchSemiRawModal(parentBox) {
    const semiEntries = Object.entries(S.items || {})
      .filter(([, it]) => it && !it.archived && it.type === 'SEMI')
      .map(([itemKey, it]) => ({
        itemKey,
        safeKey: sanitizeFirebaseKey(itemKey || it.code),
        it
      }))
      .filter(x => Boolean(x.safeKey))
      .sort((a, b) => String(a.safeKey).localeCompare(String(b.safeKey)));

    if (semiEntries.length === 0) {
      return E.showToast('目前沒有半成品料號', 'info');
    }

    const planRows = semiEntries.map(({ itemKey, safeKey, it }) => {
      const rawCode = buildSemiRawCode(safeKey);
      const rawExists = Boolean(S.items && S.items[rawCode]);
      const bomObj = S.boms && (S.boms[itemKey] || S.boms[safeKey]);
      const bomExists = getBomSteps(bomObj).length > 0;
      return { itemKey, safeKey, it, rawCode, rawExists, bomExists, actionable: !rawExists || !bomExists };
    });

    const wrap = document.createElement('div');
    wrap.className = 'wms-modal-backdrop';
    wrap.innerHTML = `
      <div class="wms-modal wide">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:10px;">
          <h3 style="margin:0;">⚡ 半成品生成鑄胚原料與 BOM（共 ${planRows.length} 項半成品）</h3>
          <button type="button" class="btn btn-outline btn-sm" id="bsr-close-x">✕</button>
        </div>

        <div style="display:flex; gap:12px; align-items:center; flex-wrap:wrap; margin-bottom:10px; padding:8px 12px; background:#f8fafc; border:1px solid var(--border); border-radius:10px; font-size:0.84rem;">
          <label style="display:inline-flex; align-items:center; gap:6px; margin:0; cursor:pointer; font-weight:700;">
            <input type="checkbox" id="bsr-check-all" checked />
            全選待處理
          </label>
          <div style="display:inline-flex; align-items:center; gap:6px;">
            <span class="muted">預設站名</span>
            <input type="text" id="bsr-default-step" class="input" value="加工" style="width:100px; padding:4px 8px; font-size:0.84rem;" />
          </div>
          <div id="bsr-summary" class="muted" style="margin-left:auto; font-weight:700;"></div>
        </div>

        <div class="table-wrap" style="max-height:54vh; overflow-y:auto;">
          <table class="data-table" style="font-size:0.84rem;">
            <thead>
              <tr>
                <th style="width:36px; text-align:center;">選</th>
                <th>半成品</th>
                <th>鑄胚原料型號</th>
                <th style="width:82px;">用量</th>
                <th>BOM</th>
              </tr>
            </thead>
            <tbody id="bsr-tbody">
              ${planRows.map((r, idx) => `
                <tr data-bsr-idx="${idx}" style="${r.actionable ? '' : 'opacity:0.55;'}">
                  <td style="text-align:center;">
                    <input type="checkbox" class="bsr-row-chk" ${r.actionable ? 'checked' : 'disabled'} />
                  </td>
                  <td>
                    <strong>${E.escapeHtml(r.it.code)}</strong>
                    ${r.it.name && r.it.name !== r.it.code ? `<div class="muted" style="font-size:0.75rem;">${E.escapeHtml(r.it.name)}</div>` : ''}
                  </td>
                  <td>
                    <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                      <input type="text" class="input bsr-raw-code" value="${E.escapeHtml(r.rawCode)}" ${r.rawExists ? 'readonly style="background:#f1f5f9; width:190px; padding:4px 8px;"' : 'style="width:190px; padding:4px 8px;"'} />
                      ${r.rawExists ? `<span class="badge badge-raw">已存在</span>` : `<span class="badge badge-green">將新增</span>`}
                    </div>
                  </td>
                  <td>
                    <input type="number" class="input bsr-qty" min="0.0001" step="0.0001" value="1" ${r.bomExists ? 'disabled' : ''} style="width:70px; padding:4px 6px;" />
                  </td>
                  <td>
                    ${r.bomExists
                      ? `<span class="badge badge-raw">已有 BOM</span>`
                      : `<label style="display:inline-flex; align-items:center; gap:5px; margin:0; cursor:pointer; font-weight:700; color:#1d4ed8;"><input type="checkbox" class="bsr-bom-chk" checked />建 BOM</label>`}
                  </td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>

        <div class="wms-modal-actions">
          <button type="button" class="btn btn-outline" id="bsr-cancel">取消</button>
          <button type="button" class="btn btn-primary" id="bsr-commit">⚡ 確認生成</button>
        </div>
      </div>`;

    document.body.appendChild(wrap);
    scanAndEnhanceAllControls(wrap);

    const summaryEl = wrap.querySelector('#bsr-summary');
    const commitBtn = wrap.querySelector('#bsr-commit');
    const checkAllInp = wrap.querySelector('#bsr-check-all');

    const updateSummary = () => {
      let rawCnt = 0, bomCnt = 0;
      wrap.querySelectorAll('#bsr-tbody tr').forEach(tr => {
        const chk = tr.querySelector('.bsr-row-chk');
        if (!chk || !chk.checked) return;
        const idx = Number(tr.dataset.bsrIdx);
        const info = planRows[idx];
        const rawVal = sanitizeFirebaseKey((tr.querySelector('.bsr-raw-code') || {}).value);
        if (rawVal && (!S.items || !S.items[rawVal])) rawCnt++;
        const bomChk = tr.querySelector('.bsr-bom-chk');
        if (!info.bomExists && bomChk && bomChk.checked) bomCnt++;
      });
      summaryEl.textContent = `將新增：原料 ${rawCnt} 筆、BOM ${bomCnt} 筆`;
      commitBtn.disabled = (rawCnt === 0 && bomCnt === 0);
    };

    updateSummary();
    wrap.querySelector('#bsr-tbody').addEventListener('change', updateSummary);
    wrap.querySelector('#bsr-tbody').addEventListener('input', updateSummary);

    checkAllInp.addEventListener('change', () => {
      wrap.querySelectorAll('.bsr-row-chk:not(:disabled)').forEach(chk => { chk.checked = checkAllInp.checked; });
      updateSummary();
    });

    const close = () => wrap.remove();
    wrap.querySelector('#bsr-close-x').addEventListener('click', close);
    wrap.querySelector('#bsr-cancel').addEventListener('click', close);
    wrap.addEventListener('click', e => { if (e.target === wrap) close(); });

    let isSubmitting = false;
    commitBtn.addEventListener('click', async () => {
      if (isSubmitting) return;
      if (!resolveAllCalcInputs(wrap)) return;
      const stepName = (wrap.querySelector('#bsr-default-step').value || '').trim() || '加工';
      const ts = serverNow();
      const updates = {};
      const createdRaws = new Set();
      let rawAdded = 0, bomAdded = 0;

      wrap.querySelectorAll('#bsr-tbody tr').forEach(tr => {
        const chk = tr.querySelector('.bsr-row-chk');
        if (!chk || !chk.checked) return;
        const info = planRows[Number(tr.dataset.bsrIdx)];
        if (!info) return;
        const semiKey = info.safeKey;
        const rawCode = sanitizeFirebaseKey((tr.querySelector('.bsr-raw-code') || {}).value);
        if (!semiKey || !rawCode || rawCode === semiKey) return;

        if ((!S.items || !S.items[rawCode]) && !createdRaws.has(rawCode)) {
          updates[`public_view/items/${rawCode}`] = buildSemiRawRecord(info.it, rawCode, ts);
          createdRaws.add(rawCode);
          rawAdded++;
        }

        const bomChk = tr.querySelector('.bsr-bom-chk');
        if (!info.bomExists && bomChk && bomChk.checked) {
          const q = E.roundQty(parseNumOrExpr((tr.querySelector('.bsr-qty') || {}).value, 1));
          updates[`public_view/boms/${semiKey}`] = buildSemiDefaultBomRecord(semiKey, rawCode, q > 0 ? q : 1, stepName, ts);
          bomAdded++;
        }
      });

      if (rawAdded === 0 && bomAdded === 0) {
        return E.showToast('沒有需要建立的項目', 'info');
      }

      const logId = genId('LOGBR'), qId = genId('QBR');
      const audit = {
        logId,
        action: 'BATCH_SEMI_RAW_GEN',
        refTxId: `SEMI-${rawAdded}R-${bomAdded}B`,
        operatorEmail: (S.auth && S.auth.email) || '',
        operatorAlias: (S.auth && S.auth.alias) || '',
        customerOrTarget: '',
        reason: `批次由半成品生成鑄胚原料 ${rawAdded} 筆、BOM ${bomAdded} 筆`,
        serverTime: ts
      };
      updates[`private_console/audit_logs/${logId}`] = audit;
      updates[`private_console/sync_queue/${qId}`] = audit;
      updates['private_console/sync_flags/itemsDirty'] = true;
      updates['private_console/sync_flags/mirrorDirty'] = true;

      isSubmitting = true;
      commitBtn.disabled = true;
      const origTxt = commitBtn.textContent;
      commitBtn.textContent = '⏳ 生成中...';
      try {
        await commitMultiPath(updates);
        close();
        E.showToast(`已生成：原料 ${rawAdded} 筆、BOM ${bomAdded} 筆`, 'success');
        if (parentBox) renderAdminItems(parentBox);
      } catch (err) {
        isSubmitting = false;
        commitBtn.disabled = false;
        commitBtn.textContent = origTxt;
        E.showToast('生成失敗：' + err.message, 'error');
      }
    });
  }

  function renderAdminItems(box) {
    const showItemForm = Boolean(CState.adminItemFormOpen);
    box.innerHTML = `
      <div class="card ${showItemForm ? '' : 'hidden'}" id="ai-form-card" style="margin-bottom:14px;">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:10px;">
          <h4 style="margin:0;">＋ 新增料號</h4>
          <button type="button" class="btn btn-outline btn-sm" id="btn-ai-close-form">收合</button>
        </div>
        <form id="form-admin-new-item">
          <div class="form-row-4">
            <div><label>型號</label><input type="text" id="ai-code" class="input" placeholder="如 400-PAD" required autocomplete="off" /></div>
            <div><label>品名</label><input type="text" id="ai-name" class="input" placeholder="如 400-PAD" autocomplete="off" /></div>
            <div><label>料號</label><input type="text" id="ai-part" class="input" placeholder="如 P-40001" autocomplete="off" /></div>
            <div><label>圖號</label><input type="text" id="ai-dwg" class="input" placeholder="如 DWG-400A" autocomplete="off" /></div>
          </div>
          <div id="ai-dup-warn" class="dup-warn-box hidden"></div>
          <div class="form-row-5" style="margin-top:8px;">
            <div>
              <label>類別</label>
              <select id="ai-type" class="input" data-no-search="1">
                <option value="RAW">原料</option>
                <option value="SEMI">半成品</option>
                <option value="FG">成品</option>
              </select>
            </div>
            <div><label>單位</label><input type="text" id="ai-unit" class="input" value="顆" /></div>
            <div><label>🏬 庫房期初</label><input type="number" id="ai-wh-init" class="input" value="0" /></div>
            <div><label>🏭 現場期初</label><input type="number" id="ai-fl-init" class="input" value="0" /></div>
            <div><label>安全量</label><input type="number" id="ai-safe" class="input" value="20" /></div>
          </div>
          <div id="ai-semi-auto-wrap" class="info-callout hidden" style="margin:8px 0 0;">
            <div style="display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap;">
              <label style="display:inline-flex; align-items:center; gap:7px; margin:0; cursor:pointer; font-weight:700; color:#1e3a8a;">
                <input type="checkbox" id="ai-auto-raw" checked />
                同步建立原料主檔與 BOM（<code id="ai-auto-raw-preview">型號-鑄胚</code>）
              </label>
              <div style="display:inline-flex; align-items:center; gap:6px; font-size:0.82rem;">
                <span>站名</span>
                <input type="text" id="ai-auto-step" class="input" value="加工" style="width:92px; padding:3px 7px; font-size:0.82rem;" />
                <span>用量</span>
                <input type="number" id="ai-auto-qty" class="input" min="0.0001" step="0.0001" value="1" style="width:68px; padding:3px 7px; font-size:0.82rem;" />
              </div>
            </div>
          </div>
          <div style="display:flex; gap:8px; align-items:flex-end; margin-top:8px; flex-wrap:wrap;">
            <div style="flex:1 1 240px;"><label>備註</label><input type="text" id="ai-note" class="input" /></div>
            <button type="submit" class="btn btn-primary">＋ 建立</button>
          </div>
        </form>
      </div>

      <div class="card">
        <div class="filter-bar" style="margin-bottom:10px;">
          <input type="text" id="admin-item-search" class="input" value="${E.escapeHtml(CState.itemSearchKw)}" placeholder="🔍 搜尋..." autocomplete="off" />
          <div class="chip-group" id="admin-item-type-chips">
            <button type="button" class="chip ${CState.itemTypeFilter === 'ALL' ? 'active' : ''}" data-itype="ALL">全部</button>
            <button type="button" class="chip ${CState.itemTypeFilter === 'RAW' ? 'active' : ''}" data-itype="RAW">原料</button>
            <button type="button" class="chip ${CState.itemTypeFilter === 'SEMI' ? 'active' : ''}" data-itype="SEMI">半成品</button>
            <button type="button" class="chip ${CState.itemTypeFilter === 'FG' ? 'active' : ''}" data-itype="FG">成品</button>
            <button type="button" class="chip ${CState.itemTypeFilter === 'ARCHIVED' ? 'active' : ''}" data-itype="ARCHIVED">已停用</button>
          </div>
          <button type="button" class="btn btn-outline btn-sm" id="btn-ai-batch-semi-raw">⚡ 半成品生成鑄胚</button>
          <button type="button" class="btn btn-primary btn-sm" id="btn-ai-toggle-form">${showItemForm ? '收合表單' : '＋ 新增料號'}</button>
        </div>
        <div id="admin-items-count" class="muted" style="font-size:0.83rem; margin-bottom:8px;"></div>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>型號 / 品名</th><th>料號 / 圖號</th><th>類別</th><th class="num">期初（庫/現）</th><th class="num">安全量</th><th>操作</th></tr></thead>
            <tbody id="admin-items-tbody"></tbody>
          </table>
        </div>
      </div>`;

    const codeInp = box.querySelector('#ai-code');
    const partInp = box.querySelector('#ai-part');
    const dwgInp = box.querySelector('#ai-dwg');
    const typeSel = box.querySelector('#ai-type');
    const semiAutoWrap = box.querySelector('#ai-semi-auto-wrap');
    const autoRawChk = box.querySelector('#ai-auto-raw');
    const autoRawPreview = box.querySelector('#ai-auto-raw-preview');
    const dupWarnEl = box.querySelector('#ai-dup-warn');

    const syncSemiAutoUi = () => {
      const isSemi = typeSel.value === 'SEMI';
      semiAutoWrap.classList.toggle('hidden', !isSemi);
      if (isSemi) {
        const previewCode = buildSemiRawCode(codeInp.value) || '型號-鑄胚';
        const existsTag = (S.items && S.items[previewCode]) ? '（已存在，僅建 BOM）' : '';
        autoRawPreview.textContent = `${previewCode}${existsTag}`;
      }
    };
    typeSel.addEventListener('change', syncSemiAutoUi);
    codeInp.addEventListener('input', syncSemiAutoUi);
    syncSemiAutoUi();

    const checkDuplicateLive = debounce(() => {
      const cVal = codeInp.value.trim();
      const pVal = partInp.value.trim();
      const dVal = dwgInp.value.trim();
      if (cVal.length < 2 && pVal.length < 2 && dVal.length < 2) {
        dupWarnEl.classList.add('hidden');
        return;
      }
      const fc = normalizeFuzzy(cVal), fp = normalizeFuzzy(pVal), fd = normalizeFuzzy(dVal);
      const hits = [];
      Object.values(S.items || {}).forEach(it => {
        if (!it) return;
        const ic = normalizeFuzzy(it.code);
        const ip = normalizeFuzzy(it.partNo || '');
        const id = normalizeFuzzy(it.drawingNo || '');
        const isExact = (fc && ic === fc) || (fp && ip && ip === fp) || (fd && id && id === fd);
        const isTypo = Boolean(cVal && isLikelyTypoPair(cVal, it.code));
        const isSimilar = (fc && fc.length >= 2 && ic.includes(fc)) ||
                          (fp && fp.length >= 2 && ip && ip.includes(fp)) ||
                          (fd && fd.length >= 2 && id && id.includes(fd));
        if (isExact || isTypo || isSimilar) hits.push({ it, isExact, isTypo });
      });

      if (hits.length === 0) {
        dupWarnEl.classList.add('hidden');
        return;
      }
      hits.sort((a, b) => ((b.isExact ? 2 : (b.isTypo ? 1 : 0)) - (a.isExact ? 2 : (a.isTypo ? 1 : 0))));
      const hasExact = hits.some(h => h.isExact);
      const hasTypo = hits.some(h => h.isTypo);
      const preview = hits.slice(0, 5).map(({ it, isExact, isTypo }) => {
        const tag = isExact ? '【完全重複】' : (isTypo ? '【拼字很像】' : '相似');
        const arch = it.archived ? '(已停用)' : '';
        return `<strong>${E.escapeHtml(it.code)}</strong>${arch}${formatItemSpecInline(it)} <span class="muted">${tag}</span>`;
      }).join(' ｜ ');
      dupWarnEl.className = `dup-warn-box ${(hasExact || hasTypo) ? 'is-danger' : ''}`;
      dupWarnEl.innerHTML = `${hasExact ? '🚨 <strong>已有相同料號</strong>' : (hasTypo ? '🚨 <strong>疑似錯字，已有相近料號</strong>' : '⚠️ <strong>已有相似料號</strong>')}：${preview}${hits.length > 5 ? ` ...等共 ${hits.length} 項` : ''}`;
      dupWarnEl.classList.remove('hidden');
    }, 100);

    [codeInp, partInp, dwgInp].forEach(el => el.addEventListener('input', checkDuplicateLive));

    box.querySelector('#form-admin-new-item').addEventListener('submit', async e => {
      e.preventDefault();
      if (!resolveAllCalcInputs(box)) return;
      const code = sanitizeFirebaseKey(codeInp.value);
      if (!code) return E.showToast('請輸入型號', 'error');
      if (S.items && S.items[code]) return E.showToast(`「${code}」已存在`, 'error');

      const typoHits = Object.keys(S.items || {}).filter(k => S.items[k] && !S.items[k].archived && isLikelyTypoPair(code, k));
      if (typoHits.length > 0) {
        const ok = confirm(`「${code}」與「${typoHits.join('、')}」很像，確定新增？`);
        if (!ok) return;
      }

      const ts = serverNow(), logId = genId('LOGI'), qId = genId('QI');
      const rec = {
        code,
        name: box.querySelector('#ai-name').value.trim() || code,
        type: typeSel.value,
        unit: box.querySelector('#ai-unit').value.trim() || '顆',
        partNo: partInp.value.trim(),
        drawingNo: dwgInp.value.trim(),
        whInitialQty: E.roundQty(parseNumOrExpr(box.querySelector('#ai-wh-init').value, 0)),
        initialQty: E.roundQty(parseNumOrExpr(box.querySelector('#ai-fl-init').value, 0)),
        safetyStock: E.roundQty(parseNumOrExpr(box.querySelector('#ai-safe').value, 20)),
        note: box.querySelector('#ai-note').value.trim(),
        archived: false,
        updatedAt: ts
      };

      const updates = {
        [`public_view/items/${code}`]: rec,
        'private_console/sync_flags/itemsDirty': true,
        'private_console/sync_flags/mirrorDirty': true
      };
      const extraNotes = [];
      if (rec.type === 'SEMI' && autoRawChk && autoRawChk.checked) {
        const rawCode = buildSemiRawCode(code);
        if (rawCode && rawCode !== code) {
          if (!S.items || !S.items[rawCode]) {
            updates[`public_view/items/${rawCode}`] = buildSemiRawRecord(rec, rawCode, ts);
            extraNotes.push(`原料 ${rawCode}`);
          }
          if (!S.boms || !S.boms[code]) {
            const stepName = (box.querySelector('#ai-auto-step').value || '').trim() || '加工';
            const autoQty = E.roundQty(parseNumOrExpr(box.querySelector('#ai-auto-qty').value, 1));
            updates[`public_view/boms/${code}`] = buildSemiDefaultBomRecord(code, rawCode, autoQty > 0 ? autoQty : 1, stepName, ts);
            extraNotes.push('BOM');
          }
        }
      }

      const audit = {
        logId,
        action: 'ITEM_CREATE',
        refTxId: code,
        operatorEmail: S.auth.email,
        operatorAlias: S.auth.alias,
        customerOrTarget: code,
        reason: `新增型號主檔 ${code}${extraNotes.length ? `（同步建立 ${extraNotes.join('、')}）` : ''}`,
        serverTime: ts
      };
      updates[`private_console/audit_logs/${logId}`] = audit;
      updates[`private_console/sync_queue/${qId}`] = audit;

      const submitBtn = box.querySelector('#form-admin-new-item button[type="submit"]');
      if (submitBtn) submitBtn.disabled = true;
      try {
        await commitMultiPath(updates);
        CState.adminItemFormOpen = false;
        E.showToast(`已建立：${code}${extraNotes.length ? `（含 ${extraNotes.join('、')}）` : ''}`, 'success');
        renderAdminItems(box);
      } catch (err) {
        if (submitBtn) submitBtn.disabled = false;
        E.showToast('建立失敗：' + err.message, 'error');
      }
    });

    const batchSemiBtn = box.querySelector('#btn-ai-batch-semi-raw');
    if (batchSemiBtn) {
      batchSemiBtn.addEventListener('click', () => openBatchSemiRawModal(box));
    }
    const toggleAiBtn = box.querySelector('#btn-ai-toggle-form');
    if (toggleAiBtn) {
      toggleAiBtn.addEventListener('click', () => {
        CState.adminItemFormOpen = !CState.adminItemFormOpen;
        renderAdminItems(box);
      });
    }
    const closeAiBtn = box.querySelector('#btn-ai-close-form');
    if (closeAiBtn) {
      closeAiBtn.addEventListener('click', () => {
        CState.adminItemFormOpen = false;
        renderAdminItems(box);
      });
    }

    const searchInp = box.querySelector('#admin-item-search');
    const debouncedItems = debounce(() => renderAdminItemsTable(), 100);
    searchInp.addEventListener('input', () => {
      CState.itemSearchKw = searchInp.value;
      debouncedItems();
    });
    box.querySelectorAll('[data-itype]').forEach(btn => {
      btn.addEventListener('click', () => {
        CState.itemTypeFilter = btn.dataset.itype;
        box.querySelectorAll('[data-itype]').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        renderAdminItemsTable();
      });
    });

    scanAndEnhanceAllControls(box);
    renderAdminItemsTable();
  }

  function renderAdminItemsTable() {
    const tbody = document.getElementById('admin-items-tbody');
    const countEl = document.getElementById('admin-items-count');
    if (!tbody) return;

    const allItems = Object.values(S.items || {}).filter(Boolean).sort((a, b) => String(a.code).localeCompare(String(b.code)));
    const kw = CState.itemSearchKw.trim();
    const tf = CState.itemTypeFilter || 'ALL';

    const filtered = allItems.filter(it => {
      if (tf === 'ARCHIVED') { if (!it.archived) return false; }
      else {
        if (it.archived) return false;
        if (tf !== 'ALL' && it.type !== tf) return false;
      }
      if (kw) {
        const hay = `${it.code} ${it.name || ''} ${it.partNo || ''} ${it.drawingNo || ''} ${it.note || ''} ${it.type || ''}`;
        if (!matchMultiKeywords(hay, kw)) return false;
      }
      return true;
    });
    if (kw) {
      filtered.sort((a, b) => scorePrimaryMatch(a.code, kw) - scorePrimaryMatch(b.code, kw) || String(a.code).localeCompare(String(b.code)));
    }

    if (countEl) {
      countEl.innerHTML = `共 <strong>${filtered.length}</strong> / ${allItems.length} 項`;
    }

    if (filtered.length === 0) {
      tbody.innerHTML = `<tr><td colspan="6" class="empty-state">查無料號</td></tr>`;
      return;
    }

    const typeCls = { FG: 'badge-fg', SEMI: 'badge-semi', RAW: 'badge-raw' };

    tbody.innerHTML = filtered.map(it => `
      <tr>
        <td>
          <strong>${E.escapeHtml(it.code)}</strong>
          ${it.whManagedByExcel ? `<span class="badge badge-blue" title="由 NAS TB庫房帳每日自動同步託管">Excel託管</span>` : ''}
          ${it.archived ? `<span class="badge badge-red">已停用</span>` : ''}
          <div class="muted" style="font-size:0.8rem;">${E.escapeHtml(it.name || it.code)}</div>
        </td>
        <td style="font-size:0.82rem;">
          <div>料：<strong>${E.escapeHtml(it.partNo || '--')}</strong></div>
          <div>圖：<strong>${E.escapeHtml(it.drawingNo || '--')}</strong></div>
        </td>
        <td><span class="badge ${typeCls[it.type] || 'badge-raw'}">${it.type === 'FG' ? '成品' : (it.type === 'SEMI' ? '半成品' : '原料')}</span></td>
        <td class="num">${E.roundQty(Number(it.whInitialQty) || 0)} / ${E.roundQty(Number(it.initialQty) || 0)}</td>
        <td class="num">${E.roundQty(Number(it.safetyStock) || 0)}</td>
        <td style="white-space:nowrap;">
          <button type="button" class="btn btn-outline btn-sm" data-edit-item="${E.escapeHtml(it.code)}">✏️ 編輯</button>
          <button type="button" class="btn btn-outline btn-sm" data-rename-item="${E.escapeHtml(it.code)}">🔄 改號</button>
          <button type="button" class="btn ${it.archived ? 'btn-success' : 'btn-danger'} btn-sm" data-arch-item="${E.escapeHtml(it.code)}">${it.archived ? '啟用' : '停用'}</button>
        </td>
      </tr>`).join('');

    tbody.querySelectorAll('[data-edit-item]').forEach(b => b.addEventListener('click', () => openEditItemModal(b.dataset.editItem)));
    tbody.querySelectorAll('[data-rename-item]').forEach(b => b.addEventListener('click', () => openRenameItemModal(b.dataset.renameItem)));
    tbody.querySelectorAll('[data-arch-item]').forEach(b => b.addEventListener('click', () => toggleArchiveItem(b.dataset.archItem)));
  }

  function openEditItemModal(code) {
    const it = S.items && S.items[code];
    if (!it) return;
    const wrap = document.createElement('div');
    wrap.className = 'wms-modal-backdrop';
    wrap.innerHTML = `
      <div class="wms-modal">
        <h3>✏️ 編輯料號：${E.escapeHtml(code)}</h3>
        <div class="form-row-2">
          <div><label>品名</label><input type="text" id="ei-name" class="input" value="${E.escapeHtml(it.name || code)}" /></div>
          <div>
            <label>類別</label>
            <select id="ei-type" class="input" data-no-search="1">
              <option value="RAW" ${it.type === 'RAW' ? 'selected' : ''}>原料</option>
              <option value="SEMI" ${it.type === 'SEMI' ? 'selected' : ''}>半成品</option>
              <option value="FG" ${it.type === 'FG' ? 'selected' : ''}>成品</option>
            </select>
          </div>
        </div>
        <div class="form-row-2">
          <div><label>料號</label><input type="text" id="ei-part" class="input" value="${E.escapeHtml(it.partNo || '')}" /></div>
          <div><label>圖號</label><input type="text" id="ei-dwg" class="input" value="${E.escapeHtml(it.drawingNo || '')}" /></div>
        </div>
        <div class="form-row-4">
          <div><label>單位</label><input type="text" id="ei-unit" class="input" value="${E.escapeHtml(it.unit || '顆')}" /></div>
          <div><label>庫房期初</label><input type="number" id="ei-wh" class="input" value="${Number(it.whInitialQty) || 0}" /></div>
          <div><label>現場期初</label><input type="number" id="ei-fl" class="input" value="${Number(it.initialQty) || 0}" /></div>
          <div><label>安全量</label><input type="number" id="ei-safe" class="input" value="${Number(it.safetyStock) || 0}" /></div>
        </div>
        <div class="form-row"><label>備註</label><input type="text" id="ei-note" class="input" value="${E.escapeHtml(it.note || '')}" /></div>
        <div class="wms-modal-actions">
          <button type="button" class="btn btn-outline" id="ei-cancel">取消</button>
          <button type="button" class="btn btn-primary" id="ei-save">💾 儲存</button>
        </div>
      </div>`;

    document.body.appendChild(wrap);
    scanAndEnhanceAllControls(wrap);
    const close = () => wrap.remove();
    wrap.querySelector('#ei-cancel').addEventListener('click', close);
    wrap.querySelector('#ei-save').addEventListener('click', async () => {
      if (!resolveAllCalcInputs(wrap)) return;
      const ts = serverNow(), logId = genId('LOGI'), qId = genId('QI');
      const next = {
        ...it,
        name: wrap.querySelector('#ei-name').value.trim() || code,
        type: wrap.querySelector('#ei-type').value,
        partNo: wrap.querySelector('#ei-part').value.trim(),
        drawingNo: wrap.querySelector('#ei-dwg').value.trim(),
        unit: wrap.querySelector('#ei-unit').value.trim() || '顆',
        whInitialQty: E.roundQty(parseNumOrExpr(wrap.querySelector('#ei-wh').value, 0)),
        initialQty: E.roundQty(parseNumOrExpr(wrap.querySelector('#ei-fl').value, 0)),
        safetyStock: E.roundQty(parseNumOrExpr(wrap.querySelector('#ei-safe').value, 0)),
        note: wrap.querySelector('#ei-note').value.trim(),
        updatedAt: ts
      };
      const audit = { logId, action: 'ITEM_EDIT', refTxId: code, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: code, reason: `更新型號主檔 ${code}`, serverTime: ts };
      try {
        await commitMultiPath({
          [`public_view/items/${code}`]: next,
          [`private_console/audit_logs/${logId}`]: audit,
          [`private_console/sync_queue/${qId}`]: audit,
          'private_console/sync_flags/itemsDirty': true,
          'private_console/sync_flags/mirrorDirty': true
        });
        close();
        E.showToast(`已更新型號 ${code}`, 'success');
      } catch (err) { E.showToast('更新失敗：' + err.message, 'error'); }
    });
  }

  async function openRenameItemModal(oldCode) {
    const it = S.items && S.items[oldCode];
    if (!it) return;
    const newRaw = prompt(`輸入 ${oldCode} 的新型號（同步更新全部紀錄）：`, oldCode);
    if (!newRaw) return;
    const newCode = sanitizeFirebaseKey(newRaw);
    if (!newCode || newCode === oldCode) return;
    if (S.items && S.items[newCode]) return E.showToast(`「${newCode}」已存在，請至帳務健檢合併`, 'error');

    const ts = serverNow(), updates = {};
    updates[`public_view/items/${newCode}`] = { ...it, code: newCode, updatedAt: ts };
    updates[`public_view/items/${oldCode}`] = null;

    Object.entries(S.boms || {}).forEach(([bk, bom]) => {
      if (!bom) return;
      let changed = false;
      const nextSteps = (bom.steps || []).map(st => ({
        ...st,
        inputs: (st.inputs || []).map(inp => {
          if (inp.itemCode === oldCode) { changed = true; return { ...inp, itemCode: newCode }; }
          return inp;
        })
      }));
      if (bk === oldCode) {
        updates[`public_view/boms/${newCode}`] = { ...bom, itemCode: newCode, steps: nextSteps, updatedAt: ts };
        updates[`public_view/boms/${oldCode}`] = null;
      } else if (changed) {
        updates[`public_view/boms/${bk}/steps`] = nextSteps;
      }
    });

    Object.entries(S.schedules || {}).forEach(([sid, sc]) => {
      if (!sc) return;
      if (sc.itemCode === oldCode) updates[`public_view/schedules/${sid}/itemCode`] = newCode;
      if (Array.isArray(sc.materialBreakdown)) {
        let mbChanged = false;
        const nextMb = sc.materialBreakdown.map(r => {
          if (!r) return r;
          let rowChanged = r.itemCode === oldCode;
          let nextComps = r.components;
          if (Array.isArray(r.components) && r.components.some(c => c && c.itemCode === oldCode)) {
            rowChanged = true;
            nextComps = r.components.map(c => (c && c.itemCode === oldCode) ? { ...c, itemCode: newCode } : c);
          }
          if (rowChanged) {
            mbChanged = true;
            const copy = { ...r, itemCode: r.itemCode === oldCode ? newCode : r.itemCode };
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
      if (tx.itemCode === oldCode) updates[`public_view/transactions/${tid}/itemCode`] = newCode;
      if (Array.isArray(tx.consumedLots) && tx.consumedLots.some(c => c.itemCode === oldCode)) {
        updates[`public_view/transactions/${tid}/consumedLots`] = tx.consumedLots.map(c => c.itemCode === oldCode ? { ...c, itemCode: newCode } : c);
      }
    });

    const logId = genId('LOGR'), qId = genId('QR');
    const audit = { logId, action: 'ITEM_RENAME', refTxId: `${oldCode}->${newCode}`, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: newCode, reason: `型號改號：${oldCode} ➔ ${newCode}`, serverTime: ts };
    updates[`private_console/audit_logs/${logId}`] = audit;
    updates[`private_console/sync_queue/${qId}`] = audit;
    updates['private_console/sync_flags/itemsDirty'] = true;
    updates['private_console/sync_flags/mirrorDirty'] = true;

    try {
      await commitMultiPath(updates);
      E.showToast(`已改號：${oldCode} ➔ ${newCode}`, 'success');
    } catch (err) { E.showToast('改號失敗：' + err.message, 'error'); }
  }

  async function toggleArchiveItem(code) {
    const it = S.items && S.items[code];
    if (!it) return;
    const nextArch = !Boolean(it.archived);
    if (!confirm(`確定${nextArch ? '停用' : '啟用'} ${code}？`)) return;
    const ts = serverNow(), logId = genId('LOGI'), qId = genId('QI');
    const audit = { logId, action: nextArch ? 'ITEM_ARCHIVE' : 'ITEM_RESTORE', refTxId: code, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: code, reason: nextArch ? '停用型號' : '重新啟用型號', serverTime: ts };
    try {
      await commitMultiPath({
        [`public_view/items/${code}/archived`]: nextArch,
        [`public_view/items/${code}/updatedAt`]: ts,
        [`private_console/audit_logs/${logId}`]: audit,
        [`private_console/sync_queue/${qId}`]: audit,
        'private_console/sync_flags/itemsDirty': true
      });
      E.showToast(`已${nextArch ? '停用' : '啟用'}型號 ${code}`, 'success');
    } catch (err) { E.showToast('操作失敗：' + err.message, 'error'); }
  }

  /* ---------- 4.5 主控台：白名單與操作履歷 ---------- */
  function renderAdminWhitelist(box) {
    const list = Object.entries(CState.whitelist || {}).map(([k, v]) => ({ key: k, ...(v || {}) }));
    box.innerHTML = `
      <div class="card" style="margin-bottom:14px;">
        <h4 style="margin:0 0 10px;">＋ 新增權限帳號</h4>
        <form id="form-wl-add">
          <div class="form-row-4">
            <div><label>Google Email</label><input type="email" id="wl-email" class="input" placeholder="user@gmail.com" required /></div>
            <div><label>名稱</label><input type="text" id="wl-alias" class="input" placeholder="如：王小明" required /></div>
            <div>
              <label>權限角色</label>
              <select id="wl-role" class="input" data-no-search="1">
                <option value="operator">操作員</option>
                <option value="admin">完整權限</option>
              </select>
            </div>
            <div style="display:flex; align-items:flex-end;"><button type="submit" class="btn btn-primary btn-block">＋ 加入</button></div>
          </div>
        </form>
      </div>
      <div class="card">
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>Email</th><th>名稱</th><th>角色</th><th>狀態</th><th>操作</th></tr></thead>
            <tbody>
              ${list.length === 0 ? `<tr><td colspan="5" class="empty-state">無名單</td></tr>` : list.map(u => `
                <tr>
                  <td><strong>${E.escapeHtml(u.email || u.key.replace(/,/g, '.'))}</strong></td>
                  <td>${E.escapeHtml(u.alias || '--')}</td>
                  <td><span class="badge ${u.role === 'admin' ? 'badge-blue' : 'badge-green'}">${u.role === 'admin' ? '完整權限' : '操作員'}</span></td>
                  <td>${u.active === false ? '<span class="badge badge-red">停用</span>' : '<span class="badge badge-green">啟用</span>'}</td>
                  <td>
                    <button type="button" class="btn btn-outline btn-sm" data-wl-toggle="${E.escapeHtml(u.key)}">${u.active === false ? '啟用' : '停用'}</button>
                    <button type="button" class="btn btn-danger btn-sm" data-wl-del="${E.escapeHtml(u.key)}">移除</button>
                  </td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>
      </div>`;

    box.querySelector('#form-wl-add').addEventListener('submit', async e => {
      e.preventDefault();
      const email = box.querySelector('#wl-email').value.trim().toLowerCase();
      const alias = box.querySelector('#wl-alias').value.trim();
      const role = box.querySelector('#wl-role').value;
      const key = emailToKey(email);
      if (!email || !alias) return;
      const ts = serverNow();
      try {
        await commitMultiPath({
          [`private_console/whitelist/${key}`]: { email, alias, role, active: true, updatedAt: ts }
        });
        E.showToast(`已新增授權帳號：${alias}`, 'success');
        renderAdminWhitelist(box);
      } catch (err) { E.showToast('新增失敗：' + err.message, 'error'); }
    });

    box.querySelectorAll('[data-wl-toggle]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const k = btn.dataset.wlToggle;
        const cur = CState.whitelist[k];
        if (!cur) return;
        await commitMultiPath({ [`private_console/whitelist/${k}/active`]: cur.active === false });
        renderAdminWhitelist(box);
      });
    });
    box.querySelectorAll('[data-wl-del]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const k = btn.dataset.wlDel;
        if (!confirm('移除此帳號？')) return;
        await commitMultiPath({ [`private_console/whitelist/${k}`]: null });
        renderAdminWhitelist(box);
      });
    });
  }

  function renderAdminAudit(box) {
    const logs = Object.values(CState.auditLogs || {})
      .filter(Boolean)
      .sort((a, b) => (Number(b.serverTime) || 0) - (Number(a.serverTime) || 0))
      .slice(0, 150);

    const fmtTs = (t) => {
      if (!t || typeof t !== 'number') return '--';
      const d = new Date(t);
      const pad = n => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    };

    box.innerHTML = `
      <div class="card">
        <h4 style="margin:0 0 10px;">🕵️ 履歷（近 ${logs.length} 筆）</h4>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>時間</th><th>動作</th><th>關聯單號</th><th>操作者</th><th>說明 / 原因</th></tr></thead>
            <tbody>
              ${logs.length === 0 ? `<tr><td colspan="5" class="empty-state">無履歷</td></tr>` : logs.map(l => `
                <tr>
                  <td style="white-space:nowrap;">${fmtTs(l.serverTime)}</td>
                  <td><span class="badge badge-blue">${E.escapeHtml(l.action || '--')}</span></td>
                  <td><code>${E.escapeHtml(l.refTxId || '--')}</code></td>
                  <td><strong>${E.escapeHtml(stripAdminText(l.operatorAlias) || '')}</strong><div class="muted" style="font-size:0.74rem;">${E.escapeHtml(l.operatorEmail || '')}</div></td>
                  <td>${E.escapeHtml(l.reason || '--')}</td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>
      </div>`;
  }

  /* ==================== 5. 登入驗證、權限切換與即時監聽 ==================== */
  function updateAuthUi() {
    const isAuth = Boolean(S.auth && S.auth.isAuthorized);
    const isAdmin = isAuth && S.auth.role === 'admin';

    const loginBtn = document.getElementById('btn-login-console');
    const userBox = document.getElementById('auth-user-box');
    const roleBadge = document.getElementById('auth-role-badge');
    const aliasEl = document.getElementById('auth-user-alias');

    if (loginBtn) loginBtn.classList.toggle('hidden', isAuth);
    if (userBox) userBox.classList.toggle('hidden', !isAuth);
    if (roleBadge) { roleBadge.textContent = ''; roleBadge.classList.add('hidden'); roleBadge.style.display = 'none'; }
    if (aliasEl) {
      const cleanAlias = stripAdminText((S.auth && (S.auth.alias || S.auth.email)) || '');
      aliasEl.textContent = cleanAlias;
      aliasEl.classList.toggle('hidden', !cleanAlias);
    }

    document.querySelectorAll('.console-only').forEach(el => el.classList.toggle('hidden', !isAuth));
    document.querySelectorAll('.admin-only').forEach(el => el.classList.toggle('hidden', !isAdmin));

    if (S.ui.activeTab === 'bom') renderBomConsole();
    else if (S.ui.activeTab === 'field') renderFieldPanel();
    else if (S.ui.activeTab === 'ledger') renderLedgerPanel();
    else if (S.ui.activeTab === 'admin') renderAdminPanel();
    else if (S.ui.activeTab === 'calendar') renderCalendarPanel();
  }

  function attachPrivateListeners() {
    if (CState.listenersAttached || S.isDemoMode) return;
    ensureFirebaseRefs();
    if (!S.db) return;
    CState.listenersAttached = true;

    S.db.ref('private_console/whitelist').on('value', snap => {
      CState.whitelist = snap.val() || {};
      if (S.ui.activeTab === 'admin' && CState.adminSubTab === 'whitelist') renderAdminPanel();
    });
    S.db.ref('private_console/audit_logs').limitToLast(200).on('value', snap => {
      CState.auditLogs = snap.val() || {};
      invalidateAuditIndex();
      if (S.ui.activeTab === 'admin' && CState.adminSubTab === 'audit') renderAdminPanel();
    });
  }

  function detachPrivateListeners() {
    if (!CState.listenersAttached) return;
    CState.listenersAttached = false;
    try {
      if (S.db) {
        S.db.ref('private_console/whitelist').off();
        S.db.ref('private_console/audit_logs').off();
      }
    } catch {}
    CState.whitelist = {};
    CState.auditLogs = {};
    invalidateAuditIndex();
  }

  async function verifyUserAuthorization(user) {
    if (!user || !user.email) {
      S.auth = { isAuthorized: false, email: '', alias: '', role: 'viewer' };
      detachPrivateListeners();
      updateAuthUi();
      return;
    }
    if (CState.isVerifyingAuth) return;
    CState.isVerifyingAuth = true;

    try {
      ensureFirebaseRefs();
      const key = emailToKey(user.email);
      const snap = await S.db.ref(`private_console/whitelist/${key}`).once('value');
      const rec = snap.val();
      if (!rec || rec.active === false) {
        E.showToast(`${user.email} 無權限`, 'error');
        await S.authInstance.signOut();
        S.auth = { isAuthorized: false, email: '', alias: '', role: 'viewer' };
        detachPrivateListeners();
      } else {
        S.auth = {
          isAuthorized: true,
          email: user.email,
          alias: rec.alias || user.displayName || user.email.split('@')[0],
          role: rec.role === 'admin' ? 'admin' : 'operator'
        };
        attachPrivateListeners();
        checkAndAutoCloseSchedules();
      }
    } catch (err) {
      E.showToast('驗證權限失敗：' + err.message, 'error');
      S.auth = { isAuthorized: false, email: '', alias: '', role: 'viewer' };
    } finally {
      CState.isVerifyingAuth = false;
      updateAuthUi();
    }
  }

  async function handleLogin() {
    if (S.isDemoMode) {
      S.auth = { isAuthorized: true, email: 'demo@local', alias: '展示帳號', role: 'admin' };
      updateAuthUi();
      E.showToast('展示模式', 'success');
      return;
    }
    ensureFirebaseRefs();
    if (!S.authInstance) return E.showToast('登入模組尚未就緒', 'error');
    const provider = new firebase.auth.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    try {
      const res = await S.authInstance.signInWithPopup(provider);
      if (res && res.user) await verifyUserAuthorization(res.user);
    } catch (err) {
      if (err && err.code === 'auth/popup-blocked') {
        try { await S.authInstance.signInWithRedirect(provider); } catch (e2) { E.showToast('登入失敗：' + e2.message, 'error'); }
      } else if (err && err.code !== 'auth/popup-closed-by-user') {
        E.showToast('登入失敗：' + err.message, 'error');
      }
    }
  }

  async function handleLogout() {
    if (!S.isDemoMode && S.authInstance) {
      try { await S.authInstance.signOut(); } catch {}
    }
    S.auth = { isAuthorized: false, email: '', alias: '', role: 'viewer' };
    detachPrivateListeners();
    updateAuthUi();
    if (['field', 'ledger', 'admin'].includes(S.ui.activeTab)) switchTabSafe('inventory');
    E.showToast('已登出', 'info');
  }

  function initAuthBindings() {
    const loginBtn = document.getElementById('btn-login-console');
    const logoutBtn = document.getElementById('btn-logout-console');
    if (loginBtn && loginBtn.dataset.authBound !== '1') {
      loginBtn.dataset.authBound = '1';
      loginBtn.addEventListener('click', handleLogin);
    }
    if (logoutBtn && logoutBtn.dataset.authBound !== '1') {
      logoutBtn.dataset.authBound = '1';
      logoutBtn.addEventListener('click', handleLogout);
    }

    if (!S.isDemoMode) {
      ensureFirebaseRefs();
      if (S.authInstance && !S.authInstance.__wmsListening) {
        S.authInstance.__wmsListening = true;
        S.authInstance.onAuthStateChanged(user => verifyUserAuthorization(user));
      }
    }
  }

  /* ==================== 6. 按需渲染生命週期與全站事件同步 ==================== */
  let publicSyncTimer = null;

  function attachPublicSyncWatcher() {
    if (S.isDemoMode || CState.publicWatcherAttached) return;
    ensureFirebaseRefs();
    if (!S.db) return;
    CState.publicWatcherAttached = true;

    const triggerSync = () => {
      clearTimeout(publicSyncTimer);
      publicSyncTimer = setTimeout(() => {
        invalidateIndexes();
        if (typeof E.recomputeAndRender === 'function') {
          try { E.recomputeAndRender(); } catch {}
        }
        onDataUpdated();
      }, 150);
    };

    ['items', 'boms', 'schedules', 'transactions'].forEach(branch => {
      S.db.ref(`public_view/${branch}`).on('value', snap => {
        S[branch] = snap.val() || {};
        triggerSync();
      });
    });

    S.db.ref('public_view/system_meta').on('value', snap => {
      CState.systemMeta = snap.val() || {};
      renderSyncHealthBadges();
    });
  }

  function activateCalendarTabExplicitly() {
    CState.readinessSubView = 'CALENDAR';
    switchTabSafe('readiness', { skipClearRel: true });
    CState.dirtyTabs.delete('readiness');
    renderUnifiedReadinessPanel();
    scrollActiveNavIntoView('readiness');
    updateTraceBackBtn();
  }

  function onTabChanged(tabName) {
    applyNavReorgUi();
    if (tabName === 'calendar') { activateCalendarTabExplicitly(); return; }
    if (/^(sim|simulation|simulator)$/i.test(String(tabName || ''))) { switchTabSafe('readiness', { skipClearRel: true }); return; }
    CState.dirtyTabs.delete(tabName);
    scrollActiveNavIntoView(tabName);
    updateTraceBackBtn();
    if (tabName === 'inventory') initSmartInventorySearch();
    else if (tabName === 'readiness') renderUnifiedReadinessPanel();
    else if (tabName === 'trace') setTimeout(() => enhanceTracePanelWithOrderHistory(true), 50);
    else if (tabName === 'bom') renderBomConsole();
    else if (tabName === 'field') renderFieldPanel();
    else if (tabName === 'ledger') renderLedgerPanel();
    else if (tabName === 'admin') renderAdminPanel();
  }

  function onDataUpdated() {
    attachPublicSyncWatcher();
    invalidateIndexes();

    const allocMap = computeGlobalOrderMaterialAllocations(false);
    renderSyncHealthBadges();
    renderShipReminderBar(allocMap);

    // 按需渲染：僅重繪當前作用中的分頁，其餘分頁標記為待更新
    const active = (S.ui && S.ui.activeTab) || 'inventory';
    ['inventory', 'readiness', 'calendar', 'trace', 'bom', 'field', 'ledger', 'admin'].forEach(t => {
      if (t !== active) CState.dirtyTabs.add(t);
    });

    if (active === 'inventory') {
      enhanceAndFilterInventoryTable();
    } else if (active === 'readiness') {
      renderUnifiedReadinessPanel(allocMap);
    } else if (active === 'calendar') {
      renderCalendarPanel();
    } else if (active === 'trace') {
      enhanceTracePanelWithOrderHistory(true);
    } else if (active === 'bom') {
      const masterSig = `${Object.keys(S.items || {}).length}-${Object.keys(S.boms || {}).length}`;
      if (masterSig !== CState.lastMasterSig) {
        CState.lastMasterSig = masterSig;
        renderBomConsole();
      } else {
        decoratePublicBomCards();
      }
    } else if (active === 'ledger') {
      renderLedgerRows();
    } else if (active === 'admin') {
      if (CState.adminSubTab === 'schedules') renderAdminSchedulesTable();
      else if (CState.adminSubTab === 'health') renderAdminPanel();
      else if (CState.adminSubTab === 'history') renderAdminHistoryTable();
      else if (CState.adminSubTab === 'items') renderAdminItemsTable();
    }

    if (S.auth && S.auth.isAuthorized) {
      checkAndAutoCloseSchedules();
    }
  }

  function init() {
    if (CState.initialized) return;
    CState.initialized = true;

    injectConsoleStyles();
    applyNavReorgUi();
    bindGlobalCalcSubmitGuard();
    ensureCalendarTabAndPanel();
    bindNavScrollAutoCenter();
    initSmartInventorySearch();
    startReadinessObserver();
    startTraceObserver();
    startBomCardObserver();
    initAuthBindings();
    attachPublicSyncWatcher();

    // 僅針對頁面初始表單控制項做一次掃描（已移除耗效能的 document.body 全域監聽）
    scanAndEnhanceAllControls(document);

    document.addEventListener('click', e => {
      const btn = e.target.closest('.nav-tab[data-tab], .mnav-btn[data-tab]');
      if (!btn || CState.isGoingBack) return;
      if (isSimTabEl(btn)) { e.preventDefault(); e.stopPropagation(); btn.remove(); return; }
      clearRelHistory();
    }, true);

    document.addEventListener('click', e => {
      const btn = e.target.closest('.nav-tab[data-tab], .mnav-btn[data-tab]');
      if (!btn) return;
      const tab = btn.dataset.tab;
      if (tab === 'calendar') {
        setTimeout(() => activateCalendarTabExplicitly(), 10);
      } else {
        setTimeout(() => onTabChanged(tab), 20);
      }
    });

    setInterval(renderSyncHealthBadges, 300000);

    applyNavReorgUi();
    updateTraceBackBtn();
    onDataUpdated();
    updateAuthUi();
  }

  Object.assign(W, {
    openCreateOrderModal,
    openEditOrderModal,
    renderAdminPanel,
    renderFieldPanel
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    setTimeout(init, 0);
  }

  return {
    init,
    onDataUpdated,
    onTabChanged,
    openLogin: handleLogin,
    logout: handleLogout,
    openOrderDetailModal,
    computeGlobalOrderMaterialAllocations,
    renderUnifiedReadinessPanel,
    collectAccountHealthIssues,
    invalidateIndexes
  };
})();
