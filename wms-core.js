/**
 * 現場物料與多階製程管理系統 - 模組 1/3：核心索引快取、跨單 FIFO、UI 元件與即時庫存 (wms-core.js)
 * ----------------------------------------------------------------------
 * 效能優化重點：
 * 1. 單次掃描交易索引快取 (Idx)：每次資料變動只掃描 transactions 1 次，查詢批號、進貨日、
 *    Excel 託管狀態、報工消耗與已出貨數皆降為 O(1) 雜湊查表。
 * 2. 跨單 FIFO 結果依 dataVersion 快取，切換分頁與開彈窗不再重複重算。
 * 3. 移除 document.body 全域 MutationObserver，改為區域按需增強；修復 invObserver 無限迴圈。
 * 4. 內建 debounce 搜尋防抖，打字過濾零卡頓。
 */

window._WmsInternal = (function () {
  const S = window.AppState;
  const E = window.AppEngine;

  const LAST_WORKLOG_KEY = 'factory_wms_last_worklog_v1';
  const SYNC_STALE_HOURS = 18;
  const nowDateObj = new Date();

  const CState = {
    initialized: false,
    isVerifyingAuth: false,
    isCheckingAutoClose: false,
    fieldType: 'WORKLOG', // INBOUND | TRANSFER | WORKLOG | OUTBOUND | SCRAP | ADJUST
    replacesTxId: null,
    reopenDraft: null,
    ledgerSearch: '',
    ledgerStatus: 'ALL',  // ALL | ACTIVE | SCRAP | ADJUST | TRANSFER | VOIDED | REVERSAL
    ledgerLimit: 80,
    adminSubTab: 'schedules', // schedules | health | history | items | whitelist | audit
    schedViewFilter: 'OPEN',  // OPEN | CLOSED | ALL
    histEditSchedId: null,
    histSearchKw: '',
    histFilterMode: 'ALL_CLOSED', // ALL_CLOSED | HIST
    histLimit: 80,
    itemSearchKw: '',
    itemTypeFilter: 'ALL',    // ALL | RAW | SEMI | FG | ARCHIVED
    invSmartSearch: '',
    whitelist: {},
    auditLogs: {},
    systemMeta: {},
    bomEditorOpen: false,
    bomDraft: null,
    selectedBomPickCode: '',
    calYear: nowDateObj.getFullYear(),
    calMonth: nowDateObj.getMonth(),
    calShowClosed: true,
    calViewMode: 'CALENDAR',  // CALENDAR | SEARCH
    shipSearchKw: '',
    shipSearchStatus: 'ALL',  // ALL | OPEN | CLOSED | ISSUE
    shipSearchFrom: '',
    shipSearchTo: '',
    shipSearchLimit: 80,
    shipColFilters: {},       // { status, date, invPo, item, qty, lot }
    invColFilters: {},        // { [colIdx]: keyword }
    readinessSubView: 'CARDS', // CARDS | CALENDAR | SEARCH
    readinessFilter: 'ALL',   // ALL | GREEN | RED
    relHistory: [],           // 關聯跳轉堆疊：[{ type: 'ORDER_MODAL'|'TRACE', ... }]
    isGoingBack: false,
    reminderCollapsed: true,
    adminItemFormOpen: false,
    adminHistFormOpen: false,
    lastMasterSig: '',
    listenersAttached: false,
    publicWatcherAttached: false,
    bomObserver: null,
    invObserver: null,
    readinessObserver: null,
    traceObserver: null,
    dirtyTabs: new Set()
  };

  /* ==================== 0. 單次交易索引快取 (O(1) 查詢核心) ==================== */
  const Idx = {
    version: 0,
    builtVersion: -1,
    lotEarliestInDate: new Map(),     // "itemCode||lotNo" -> "YYYY-MM-DD"
    whExcelLots: new Set(),           // "itemCode||lotNo"
    txByItemLot: new Map(),           // "itemCode||lotLow" -> tx[]
    worklogsByItemLot: new Map(),     // "itemCode||lotLow" -> worklog tx[]
    consumedByItemLot: new Map(),     // "itemCode||lotLow" -> {tx, qty}[]
    outboundBySched: new Map(),       // schedId -> outbound tx[]
    outboundQtyBySched: new Map(),    // schedId -> number
    outboundNoSchedByInvItem: new Map(), // "invLow||itemCode" -> outbound tx[]
    deliveredToWhBySched: new Map(),  // schedId -> number
    reversedTargetIds: new Set(),     // txId
    whLotsByItem: new Map(),          // itemCode -> [{lotNo, qty}]
    flLotsByItem: new Map(),          // itemCode -> [{lotNo, qty}]
    histLotsByItem: new Map(),        // itemCode -> lotNo[]
    auditByRef: new Map(),            // refTxId -> auditLog
    auditBuiltLen: -1,
    allocNormal: null,
    healthCache: null,
    healthCacheVersion: -1
  };

  function invalidateIndexes() {
    Idx.version++;
    Idx.allocNormal = null;
    Idx.healthCache = null;
  }

  function invalidateAuditIndex() {
    Idx.auditBuiltLen = -1;
  }

  function ensureAuditIndex() {
    const logs = CState.auditLogs || {};
    const keys = Object.keys(logs);
    if (Idx.auditBuiltLen === keys.length) return Idx.auditByRef;
    Idx.auditByRef.clear();
    for (let i = 0; i < keys.length; i++) {
      const l = logs[keys[i]];
      if (l && l.refTxId && !Idx.auditByRef.has(l.refTxId)) {
        Idx.auditByRef.set(l.refTxId, l);
      }
    }
    Idx.auditBuiltLen = keys.length;
    return Idx.auditByRef;
  }

  function ensureIndexes() {
    if (Idx.builtVersion === Idx.version) return Idx;

    Idx.lotEarliestInDate.clear();
    Idx.whExcelLots.clear();
    Idx.txByItemLot.clear();
    Idx.worklogsByItemLot.clear();
    Idx.consumedByItemLot.clear();
    Idx.outboundBySched.clear();
    Idx.outboundQtyBySched.clear();
    Idx.outboundNoSchedByInvItem.clear();
    Idx.deliveredToWhBySched.clear();
    Idx.reversedTargetIds.clear();
    Idx.whLotsByItem.clear();
    Idx.flLotsByItem.clear();
    Idx.histLotsByItem.clear();

    const txs = Object.values(S.transactions || {});
    const histTemp = new Map(); // itemCode -> Array<{lotNo, createdAt}>

    for (let i = 0; i < txs.length; i++) {
      const tx = txs[i];
      if (!tx) continue;

      if (tx.txType === 'REVERSAL') {
        if (tx.reversalOfTxId) Idx.reversedTargetIds.add(tx.reversalOfTxId);
        continue;
      }
      if (tx.status !== 'ACTIVE') continue;

      const code = tx.itemCode ? String(tx.itemCode).trim() : '';
      const lot = tx.lotNo ? String(tx.lotNo).trim() : '';
      const lotLow = lot.toLowerCase();
      const goodQ = Number(tx.goodQty) || 0;

      if (code && lot) {
        const keyExact = `${code}||${lot}`;
        const keyLow = `${code}||${lotLow}`;

        let arr = Idx.txByItemLot.get(keyLow);
        if (!arr) { arr = []; Idx.txByItemLot.set(keyLow, arr); }
        arr.push(tx);

        const isSource = tx.txType === 'INBOUND' || (tx.txType === 'WORKLOG' && tx.isFinalStep) || (tx.txType === 'ADJUST' && goodQ > 0);
        if (isSource) {
          const d = tx.txDate || '9999-99-99';
          const prev = Idx.lotEarliestInDate.get(keyExact);
          if (!prev || d < prev) Idx.lotEarliestInDate.set(keyExact, d);
        }

        if (tx.txType === 'INBOUND' && tx.location === 'WH' && tx.source === 'WH_LEDGER_SYNC') {
          Idx.whExcelLots.add(keyExact);
        }

        if (tx.txType === 'WORKLOG') {
          let wArr = Idx.worklogsByItemLot.get(keyLow);
          if (!wArr) { wArr = []; Idx.worklogsByItemLot.set(keyLow, wArr); }
          wArr.push(tx);
        }

        let hArr = histTemp.get(code);
        if (!hArr) { hArr = []; histTemp.set(code, hArr); }
        hArr.push({ lotNo: lot, ts: Number(tx.createdAt) || 0 });
      }

      if (tx.txType === 'WORKLOG') {
        const cLots = Array.isArray(tx.consumedLots) ? tx.consumedLots : Object.values(tx.consumedLots || {});
        for (let ci = 0; ci < cLots.length; ci++) {
          const cl = cLots[ci];
          if (!cl || !cl.itemCode || !cl.lotNo) continue;
          const cq = E.roundQty(Number(cl.qty) || 0);
          if (cq <= 0.0001) continue;
          const ck = `${String(cl.itemCode).trim()}||${String(cl.lotNo).trim().toLowerCase()}`;
          let cArr = Idx.consumedByItemLot.get(ck);
          if (!cArr) { cArr = []; Idx.consumedByItemLot.set(ck, cArr); }
          cArr.push({ tx, qty: cq });
        }
      }

      if (tx.txType === 'OUTBOUND') {
        if (tx.schedId) {
          let oArr = Idx.outboundBySched.get(tx.schedId);
          if (!oArr) { oArr = []; Idx.outboundBySched.set(tx.schedId, oArr); }
          oArr.push(tx);
          Idx.outboundQtyBySched.set(tx.schedId, E.roundQty((Idx.outboundQtyBySched.get(tx.schedId) || 0) + goodQ));
        } else if (tx.invoiceNo && code) {
          const ik = `${String(tx.invoiceNo).toLowerCase()}||${code}`;
          let oArr = Idx.outboundNoSchedByInvItem.get(ik);
          if (!oArr) { oArr = []; Idx.outboundNoSchedByInvItem.set(ik, oArr); }
          oArr.push(tx);
        }
      }

      if (tx.schedId) {
        const isToWh = (tx.txType === 'TRANSFER' && tx.transferDir === 'FLOOR_TO_WH') ||
                       (tx.txType === 'WORKLOG' && tx.isFinalStep && tx.location === 'WH');
        if (isToWh) {
          Idx.deliveredToWhBySched.set(tx.schedId, E.roundQty((Idx.deliveredToWhBySched.get(tx.schedId) || 0) + goodQ));
        }
      }
    }

    histTemp.forEach((arr, code) => {
      arr.sort((a, b) => b.ts - a.ts);
      const seen = new Set();
      const uniq = [];
      for (let i = 0; i < arr.length && uniq.length < 20; i++) {
        if (!seen.has(arr[i].lotNo)) {
          seen.add(arr[i].lotNo);
          uniq.push(arr[i].lotNo);
        }
      }
      Idx.histLotsByItem.set(code, uniq);
    });

    const sortLotList = (list) => list.sort((a, b) => {
      if (a.lotNo === 'INIT' || a.lotNo === 'WH-INIT') return -1;
      if (b.lotNo === 'INIT' || b.lotNo === 'WH-INIT') return 1;
      return a.lotNo.localeCompare(b.lotNo);
    });

    const buildLotMapIndex = (rawMap, targetMap) => {
      const entries = Object.entries(rawMap || {});
      for (let i = 0; i < entries.length; i++) {
        const [k, rawQ] = entries[i];
        const qty = E.roundQty(rawQ);
        if (Math.abs(qty) <= 0.0001) continue;
        const sep = k.indexOf('||');
        if (sep === -1) continue;
        const code = k.slice(0, sep);
        const lotNo = k.slice(sep + 2);
        let arr = targetMap.get(code);
        if (!arr) { arr = []; targetMap.set(code, arr); }
        arr.push({ lotNo, qty });
      }
      targetMap.forEach(sortLotList);
    };

    buildLotMapIndex(S.computed && S.computed.whLots, Idx.whLotsByItem);
    buildLotMapIndex(S.computed && S.computed.lots, Idx.flLotsByItem);

    Idx.builtVersion = Idx.version;
    return Idx;
  }

  /* ==================== 1. 注入完整樣式 ==================== */
  function injectConsoleStyles() {
    if (document.getElementById('console-injected-styles')) return;
    const style = document.createElement('style');
    style.id = 'console-injected-styles';
    style.textContent = `
      /* 上方主導覽列：手機與窄螢幕橫向滑動＋清晰水平拉桿 */
      .main-nav {
        display: flex !important;
        flex-wrap: nowrap !important;
        overflow-x: auto !important;
        overflow-y: hidden !important;
        -webkit-overflow-scrolling: touch;
        scroll-behavior: smooth;
        scrollbar-width: thin;
        scrollbar-color: #94a3b8 #e2e8f0;
        padding-bottom: 6px !important;
        gap: 4px;
      }
      .main-nav .nav-tab { flex: 0 0 auto !important; white-space: nowrap !important; }
      .main-nav::-webkit-scrollbar { height: 8px; }
      .main-nav::-webkit-scrollbar-track { background: #e2e8f0; border-radius: 999px; }
      .main-nav::-webkit-scrollbar-thumb { background: #64748b; border-radius: 999px; border: 1px solid #e2e8f0; }
      .main-nav::-webkit-scrollbar-thumb:hover { background: #334155; }
      body.mode-mobile .main-nav::-webkit-scrollbar { height: 9px; }

      /* 強制隱藏舊版 4 張 KPI 大卡（防呆節點仍保留於 DOM） */
      #kpi-summary { display: none !important; }

      /* 左上角雲端同步健康燈 */
      .sync-health-wrap { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 4px; align-items: center; }
      .sync-pill {
        display: inline-flex; align-items: center; gap: 4px;
        font-size: 0.72rem; font-weight: 700; padding: 2px 8px; border-radius: 999px;
        border: 1px solid #cbd5e1; background: #f8fafc; color: #334155;
      }
      .sync-pill.ok { background: #ecfdf5; border-color: #86efac; color: #166534; }
      .sync-pill.warn { background: #fffbeb; border-color: #f59e0b; color: #92400e; }
      .sync-pill.err { background: #fef2f2; border-color: #fca5a5; color: #991b1b; }

      /* 3/4/5 欄表單網格排版 */
      .form-row-3, .form-row-4, .form-row-5 {
        display: grid; gap: 10px; margin-bottom: 10px; align-items: end;
      }
      .form-row-3 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
      .form-row-4 { grid-template-columns: repeat(4, minmax(0, 1fr)); }
      .form-row-5 { grid-template-columns: repeat(5, minmax(0, 1fr)); }
      .form-row-3 > div, .form-row-4 > div, .form-row-5 > div { min-width: 0; }
      .form-row-3 label, .form-row-4 label, .form-row-5 label {
        display: block; font-size: 0.84rem; font-weight: 600; margin-bottom: 4px; color: var(--muted);
      }
      @media (max-width: 820px) {
        .form-row-3, .form-row-4, .form-row-5 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      }
      @media (max-width: 480px) {
        .form-row-3, .form-row-4, .form-row-5 { grid-template-columns: 1fr; }
      }
      body.mode-mobile .form-row-3,
      body.mode-mobile .form-row-4,
      body.mode-mobile .form-row-5 { grid-template-columns: repeat(2, minmax(0, 1fr)); }

      /* 搜尋框最小寬度修正 */
      #inv-smart-search { min-width: 240px; flex: 1 1 280px; }
      #panel-admin .filter-bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
      #admin-item-search { min-width: 260px; flex: 1 1 320px; width: auto; max-width: none; }

      /* 現場登錄 6 欄模式按鈕 */
      .field-mode-grid { display: grid; grid-template-columns: repeat(6, 1fr); gap: 10px; margin-bottom: 16px; }
      .big-mode-btn {
        border: 2px solid var(--border); background: var(--surface); border-radius: 14px;
        padding: 14px 8px; cursor: pointer; text-align: center; transition: all 0.15s;
        display: flex; flex-direction: column; align-items: center; gap: 5px; font-weight: 700; font-size: 0.9rem;
      }
      .big-mode-btn .ico { font-size: 1.6rem; line-height: 1; }
      .big-mode-btn.active { border-color: var(--primary); background: var(--blue-bg); color: #1e3a8a; box-shadow: var(--shadow); }
      .big-mode-btn.mode-scrap.active { border-color: #dc2626; background: #fef2f2; color: #991b1b; }
      @media (max-width: 920px) { .field-mode-grid { grid-template-columns: repeat(3, 1fr); } }
      @media (max-width: 560px) { .field-mode-grid { grid-template-columns: repeat(2, 1fr); } }
      body.mode-mobile .field-mode-grid { grid-template-columns: repeat(2, 1fr); }
      body.mode-mobile .big-mode-btn { padding: 15px 8px; font-size: 0.95rem; }

      .reason-chip-bar { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 8px; }
      .reason-chip {
        border: 1px solid #cbd5e1; background: #f8fafc; color: #334155;
        border-radius: 999px; padding: 3px 10px; font-size: 0.78rem; cursor: pointer;
      }
      .reason-chip:hover { border-color: #dc2626; background: #fef2f2; color: #991b1b; }

      .replace-banner {
        background: #fffbeb; border: 2px solid #f59e0b; color: #92400e;
        padding: 10px 14px; border-radius: 10px; margin-bottom: 14px;
        display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap;
      }

      .transfer-dir-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-bottom: 12px; }
      .dir-card-btn {
        border: 2px solid var(--border); background: var(--surface-alt); border-radius: 12px;
        padding: 12px; cursor: pointer; text-align: left; transition: all 0.15s;
      }
      .dir-card-btn.active { border-color: var(--primary); background: #eff6ff; }
      .dir-card-btn strong { display: block; font-size: 0.95rem; }
      .dir-card-btn span { font-size: 0.8rem; color: var(--muted); }
      @media (max-width: 640px) { .transfer-dir-grid { grid-template-columns: 1fr; } }

      .mat-alloc-card {
        background: var(--surface-alt); border: 1px solid var(--border); border-radius: 10px;
        padding: 12px; margin-bottom: 10px;
      }
      .mat-alloc-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 8px; }
      .lot-split-row { display: grid; grid-template-columns: 1fr 110px auto; gap: 8px; margin-bottom: 6px; align-items: center; }

      .qty-label-row { display: flex; justify-content: space-between; align-items: center; gap: 6px; margin-bottom: 4px; }
      .qty-label-row label { margin-bottom: 0 !important; }
      .qty-fill-btn {
        border: 1px solid #93c5fd; background: #eff6ff; color: #1d4ed8;
        border-radius: 999px; padding: 1px 9px; font-size: 0.74rem; font-weight: 700; cursor: pointer;
      }
      .qty-fill-btn:hover { background: #2563eb; color: #fff; }

      .spec-sub { font-size: 0.76rem; color: #475569; margin-top: 2px; display: flex; gap: 6px; flex-wrap: wrap; }
      .spec-pill { background: #f1f5f9; border: 1px solid #cbd5e1; border-radius: 5px; padding: 0 5px; font-family: ui-monospace, monospace; }

      .order-lines-box {
        background: var(--surface-alt); border: 1px solid var(--border); border-radius: 10px;
        padding: 10px 12px; margin: 10px 0 12px;
      }
      .order-line-row {
        display: grid; grid-template-columns: 1.6fr 78px 92px 92px 115px 122px auto; gap: 6px; align-items: center; margin-bottom: 8px;
      }
      .order-line-row.edit-mode {
        grid-template-columns: 1.35fr 72px 72px 72px 108px 116px 108px auto;
      }
      .order-line-row.edit-mode .wms-combo-input { padding-right: 38px !important; }
      @media (max-width: 860px) {
        .order-line-row, .order-line-row.edit-mode { grid-template-columns: 1fr 1fr; }
      }
      .order-line-item-card {
        border: 1px solid var(--border); border-radius: 10px; padding: 10px 12px;
        margin-bottom: 10px; background: #fff;
      }
      .order-line-item-card.light-RED, .order-line-item-card.light-ISSUE { border-left: 4px solid #dc2626; }
      .order-line-item-card.light-YELLOW { border-left: 4px solid #d97706; }
      .order-line-item-card.light-GREEN { border-left: 4px solid #16a34a; }
      .order-line-item-card.light-CLOSED { border-left: 4px solid #64748b; background: #f8fafc; }

      /* 統一出貨評估分頁：視覺化框格卡片（桌機 3 欄 / 平板與手機 2 欄） */
      .readiness-toolbar {
        display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap;
        background: #f8fafc; border: 1px solid var(--border); border-radius: 12px; padding: 10px 14px; margin-bottom: 14px;
      }
      .rd-filter-pill {
        border: 1.5px solid transparent; border-radius: 999px; padding: 4px 10px;
        font-size: 0.8rem; font-weight: 700; cursor: pointer; transition: all 0.14s;
        display: inline-flex; align-items: center; gap: 4px; background: #fff; color: var(--text);
      }
      .rd-filter-pill:hover { transform: translateY(-1px); box-shadow: 0 2px 6px rgba(15, 23, 42, 0.08); }
      .rd-filter-pill.is-all { border-color: #cbd5e1; color: #334155; }
      .rd-filter-pill.is-green { background: #dcfce7; color: #166534; }
      .rd-filter-pill.is-yellow { background: #fef3c7; color: #92400e; }
      .rd-filter-pill.is-red { background: #fee2e2; color: #991b1b; }
      .rd-filter-pill.active { border-color: #2563eb; box-shadow: 0 0 0 2px rgba(37, 99, 235, 0.22); }

      .readiness-grid {
        display: grid;
        grid-template-columns: repeat(3, minmax(0, 1fr));
        gap: 14px;
        width: 100%;
      }
      @media (max-width: 1024px) {
        .readiness-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
      }
      @media (max-width: 360px) {
        .readiness-grid { grid-template-columns: 1fr; }
      }
      body.mode-mobile .readiness-grid {
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 10px;
      }

      .readiness-card {
        background: #fff; border: 1px solid var(--border); border-top: 4px solid #cbd5e1;
        border-radius: 14px; padding: 14px 15px 12px;
        box-shadow: 0 2px 8px rgba(15, 23, 42, 0.05);
        display: flex; flex-direction: column; gap: 9px;
        cursor: pointer; transition: transform 0.16s ease, box-shadow 0.16s ease, border-color 0.16s ease;
        position: relative; text-align: left; min-width: 0;
      }
      .readiness-card:hover, .readiness-card:focus-visible {
        transform: translateY(-2px);
        box-shadow: 0 10px 24px rgba(15, 23, 42, 0.12);
        border-color: #93c5fd;
        outline: none;
      }
      .readiness-card:active { transform: translateY(0); }
      .readiness-card.light-GREEN { border-top-color: #16a34a; }
      .readiness-card.light-YELLOW { border-top-color: #d97706; }
      .readiness-card.light-RED, .readiness-card.light-ISSUE { border-top-color: #dc2626; }

      .rd-card-top {
        display: flex; justify-content: space-between; align-items: flex-start; gap: 8px;
      }
      .rd-card-top-left {
        display: flex; flex-direction: column; align-items: flex-start; gap: 4px; min-width: 0; flex: 1 1 auto;
      }
      .rd-card-top-right {
        display: flex; flex-direction: column; align-items: flex-end; gap: 5px; flex: 0 0 auto; text-align: right;
      }
      .rd-date-chip {
        display: inline-flex; flex-direction: column; align-items: center; justify-content: center;
        padding: 4px 11px 5px; border-radius: 10px; min-width: 72px;
        background: linear-gradient(180deg, #ffffff 0%, #f8fafc 100%);
        border: 1px solid #dbeafe; box-shadow: 0 1px 3px rgba(37, 99, 235, 0.06);
        font-variant-numeric: tabular-nums; line-height: 1.1; white-space: nowrap;
      }
      .rd-date-chip.tone-urgent {
        background: linear-gradient(180deg, #fff5f5 0%, #fef2f2 100%);
        border-color: #fecaca; box-shadow: 0 1px 3px rgba(220, 38, 38, 0.07);
      }
      .rd-date-chip.tone-soon {
        background: linear-gradient(180deg, #fffdf5 0%, #fffbeb 100%);
        border-color: #fde68a; box-shadow: 0 1px 3px rgba(217, 119, 6, 0.07);
      }
      .rd-date-chip.tone-muted {
        background: #f8fafc; border-color: #e2e8f0; box-shadow: none;
      }
      .rd-date-yr {
        font-size: 0.66rem; font-weight: 600; color: #94a3b8;
        letter-spacing: 0.06em; margin-bottom: 1px;
      }
      .rd-date-chip.tone-urgent .rd-date-yr { color: #f87171; }
      .rd-date-chip.tone-soon .rd-date-yr { color: #d97706; opacity: 0.8; }
      .rd-date-md {
        font-size: 1.06rem; font-weight: 700; color: #1e40af; letter-spacing: 0.01em;
      }
      .rd-date-chip.tone-urgent .rd-date-md { color: #b91c1c; }
      .rd-date-chip.tone-soon .rd-date-md { color: #b45309; }
      .rd-date-chip.tone-muted .rd-date-md { color: #64748b; font-size: 0.84rem; }
      .rd-date-sep {
        font-weight: 500; opacity: 0.45; margin: 0 1px;
      }
      .rd-card-model {
        font-size: 1.2rem; font-weight: 800; color: #0f172a; line-height: 1.2;
        word-break: break-word; margin-top: 2px;
      }
      .rd-card-order {
        display: flex; align-items: center; gap: 5px; flex-wrap: wrap;
        font-size: 0.8rem; font-weight: 700; color: #475569;
      }

      .rd-metrics-row {
        display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px;
      }
      .rd-metric-box {
        background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px;
        padding: 7px 10px; display: flex; flex-direction: column; align-items: center; justify-content: center;
      }
      .rd-metric-lbl { font-size: 0.72rem; font-weight: 700; color: #64748b; }
      .rd-metric-val { font-size: 1.22rem; font-weight: 800; color: #0f172a; line-height: 1.2; margin-top: 1px; }
      .rd-metric-box.is-done { background: #ecfdf5; border-color: #bbf7d0; }
      .rd-metric-box.is-done .rd-metric-val { color: #166534; }
      .rd-metric-box.is-todo { background: #eff6ff; border-color: #bfdbfe; }
      .rd-metric-box.is-todo .rd-metric-val { color: #1d4ed8; }
      .rd-metric-box.is-short { background: #fef2f2; border-color: #fecaca; }
      .rd-metric-box.is-short .rd-metric-val { color: #b91c1c; }

      .rd-mini-prog {
        height: 5px; background: #e2e8f0; border-radius: 999px; overflow: hidden;
      }
      .rd-mini-prog-fill {
        height: 100%; border-radius: 999px; transition: width 0.25s ease;
      }
      .rd-mini-prog-fill.light-GREEN { background: #16a34a; }
      .rd-mini-prog-fill.light-YELLOW { background: #d97706; }
      .rd-mini-prog-fill.light-RED, .rd-mini-prog-fill.light-ISSUE { background: #dc2626; }

      .rd-card-alert {
        border-radius: 8px; padding: 6px 9px; font-size: 0.78rem; font-weight: 700; line-height: 1.35;
        word-break: break-word;
      }
      .rd-card-alert.is-red { background: #fef2f2; border: 1px solid #fecaca; color: #991b1b; }
      .rd-card-alert.is-yellow { background: #fffbeb; border: 1px solid #fde68a; color: #92400e; }

      .rd-card-foot {
        margin-top: auto; padding-top: 8px; border-top: 1px dashed #e2e8f0;
        display: flex; justify-content: space-between; align-items: center; gap: 6px;
        font-size: 0.8rem; color: #475569; font-weight: 700;
      }
      .rd-card-arrow {
        color: #94a3b8; font-size: 1rem; font-weight: 800; line-height: 1; transition: transform 0.15s, color 0.15s;
      }
      .readiness-card:hover .rd-card-arrow { transform: translateX(3px); color: #2563eb; }

      body.mode-mobile .readiness-card { padding: 10px 10px 9px; gap: 7px; border-radius: 12px; }
      body.mode-mobile .rd-date-chip { padding: 3px 8px 4px; min-width: 58px; border-radius: 8px; }
      body.mode-mobile .rd-date-yr { font-size: 0.6rem; }
      body.mode-mobile .rd-date-md { font-size: 0.88rem; }
      body.mode-mobile .rd-card-model { font-size: 0.98rem; }
      body.mode-mobile .rd-card-order { font-size: 0.72rem; }
      body.mode-mobile .rd-metric-box { padding: 5px 6px; }
      body.mode-mobile .rd-metric-val { font-size: 1.02rem; }

      /* 本單用料與進貨批號 (全域跨單 FIFO) 區塊 */
      .mat-trace-box {
        background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 10px;
        padding: 10px 12px; margin-top: 8px;
      }
      .mat-trace-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 6px; }
      .mat-trace-sub { font-size: 0.78rem; color: #334155; background: #eff6ff; border: 1px solid #bfdbfe; border-radius: 7px; padding: 5px 8px; margin-bottom: 7px; }
      .mat-trace-table { width: 100%; border-collapse: collapse; font-size: 0.8rem; }
      .mat-trace-table th, .mat-trace-table td { padding: 5px 6px; border-bottom: 1px solid #e2e8f0; text-align: left; }
      .mat-trace-table th { color: var(--muted); font-weight: 700; }
      .mat-trace-table tr.row-fg td { background: #ecfdf5; }
      .mat-trace-table tr.row-shortage td { background: #fef2f2; color: #991b1b; }
      .mat-edit-row { display: grid; grid-template-columns: 1.2fr 1.2fr 115px 90px auto; gap: 6px; margin-bottom: 6px; align-items: center; }
      @media (max-width: 680px) { .mat-edit-row { grid-template-columns: 1fr 1fr; } }

      /* 點擊成品展開零組件與進貨追溯抽屜 */
      .mat-trace-table tr.mat-row-clickable { cursor: pointer; transition: background 0.12s; }
      .mat-trace-table tr.mat-row-clickable:hover td { filter: brightness(0.96); }
      .mat-exp-arrow { display: inline-block; width: 14px; font-size: 0.72rem; color: #2563eb; margin-right: 3px; }
      .comp-drawer-row td { background: #f8fafc !important; padding: 10px 12px !important; border-bottom: 2px solid #cbd5e1 !important; }
      .comp-drawer-box { background: #fff; border: 1px solid #93c5fd; border-radius: 9px; padding: 10px 12px; }
      .comp-drawer-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 8px; }
      .comp-self-meta { font-size: 0.78rem; color: #334155; background: #f1f5f9; border-radius: 6px; padding: 5px 8px; margin-bottom: 8px; }
      .comp-sub-table { width: 100%; border-collapse: collapse; font-size: 0.78rem; }
      .comp-sub-table th, .comp-sub-table td { padding: 5px 6px; border-bottom: 1px solid #e2e8f0; text-align: left; }
      .comp-sub-table th { background: #eff6ff; color: #1e3a8a; font-weight: 700; }
      .comp-edit-row { display: grid; grid-template-columns: 1.2fr 1.1fr 105px 1.2fr 82px auto; gap: 6px; margin-bottom: 6px; align-items: center; }
      @media (max-width: 780px) { .comp-edit-row { grid-template-columns: 1fr 1fr; } }

      /* 帳務健檢與一鍵修復卡片 */
      .health-summary-grid { display: grid; grid-template-columns: repeat(5, 1fr); gap: 8px; margin-bottom: 14px; }
      @media (max-width: 820px) { .health-summary-grid { grid-template-columns: repeat(2, 1fr); } }
      .health-kpi {
        background: #fff; border: 1px solid var(--border); border-radius: 10px;
        padding: 10px 12px; text-align: center;
      }
      .health-kpi.has-err { border-color: #fca5a5; background: #fef2f2; }
      .health-kpi.has-warn { border-color: #fcd34d; background: #fffbeb; }
      .health-kpi.all-ok { border-color: #86efac; background: #ecfdf5; }
      .health-kpi .num { font-size: 1.35rem; font-weight: 800; }
      .health-kpi .lbl { font-size: 0.76rem; color: var(--muted); margin-top: 2px; }
      .health-section-card { margin-bottom: 14px; border-left: 4px solid #cbd5e1; }
      .health-section-card.sev-high { border-left-color: #dc2626; }
      .health-section-card.sev-warn { border-left-color: #d97706; }
      .health-section-card.sev-info { border-left-color: #2563eb; }
      .health-section-card.sev-ok { border-left-color: #16a34a; }

      /* 分頁載入更多列 */
      .load-more-row td { text-align: center; background: #f8fafc; padding: 10px; }

      /* 出貨月曆內「月曆檢視 / 全部出貨搜尋」切換與搜尋面板 */
      .cal-view-switch { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 12px; }
      .cal-view-btn {
        border: 1px solid var(--border); background: var(--surface); border-radius: 999px;
        padding: 7px 16px; font-size: 0.88rem; font-weight: 700; cursor: pointer;
      }
      .cal-view-btn.active { background: var(--primary); color: #fff; border-color: var(--primary); }
      .ship-search-grid {
        display: grid; grid-template-columns: 2fr 130px 130px auto; gap: 8px; align-items: center; margin-bottom: 10px;
      }
      @media (max-width: 760px) { .ship-search-grid { grid-template-columns: 1fr 1fr; } }
      .lot-chip-mini {
        display: inline-block; background: #f1f5f9; border: 1px solid #cbd5e1; border-radius: 6px;
        padding: 1px 6px; font-size: 0.74rem; margin: 1px 3px 1px 0; font-family: ui-monospace, monospace;
      }
      .lot-chip-mini.clickable { cursor: pointer; transition: all 0.12s; }
      .lot-chip-mini.clickable:hover { border-color: #2563eb; background: #dbeafe; color: #1e3a8a; transform: translateY(-1px); }
      .lot-chip-mini.is-fg { background: #dcfce7; border-color: #86efac; color: #166534; }
      .lot-chip-mini.is-short { background: #fee2e2; border-color: #fca5a5; color: #991b1b; }

      /* 主控台料號主檔重複與拼字預警 */
      .dup-warn-box {
        background: #fffbeb; border: 1px solid #f59e0b; color: #92400e;
        border-radius: 8px; padding: 7px 11px; font-size: 0.82rem; margin: 8px 0 0;
      }
      .dup-warn-box.is-danger { background: #fef2f2; border-color: #ef4444; color: #991b1b; }

      /* Excel 導入拖拉區與預覽表 */
      .excel-drop-zone {
        border: 2px dashed #93c5fd; background: #f8fafc; border-radius: 12px;
        padding: 16px; text-align: center; cursor: pointer; transition: all 0.15s; margin: 10px 0;
      }
      .excel-drop-zone:hover, .excel-drop-zone.dragover { background: #eff6ff; border-color: var(--primary); }
      .excel-preview-wrap { max-height: 290px; overflow: auto; border: 1px solid var(--border); border-radius: 10px; margin-top: 10px; }

      /* 全站統一「可打字填寫＋下拉選擇」智慧選單 */
      .wms-combo { position: relative; width: 100%; }
      .wms-native-hidden { display: none !important; }
      .wms-combo-input { padding-right: 52px !important; cursor: text; }
      .wms-combo-clear {
        position: absolute; right: 26px; top: 50%; transform: translateY(-50%);
        border: none; background: #e2e8f0; color: #475569;
        width: 19px; height: 19px; border-radius: 50%; font-size: 0.72rem;
        line-height: 1; cursor: pointer; display: grid; place-items: center; padding: 0;
      }
      .wms-combo-clear:hover { background: #cbd5e1; color: #0f172a; }
      .wms-combo-arrow {
        position: absolute; right: 9px; top: 50%; transform: translateY(-50%);
        color: #64748b; font-size: 0.74rem; cursor: pointer; padding: 4px;
      }
      .wms-combo-menu {
        position: absolute; left: 0; right: 0; top: calc(100% + 4px);
        background: #fff; border: 1px solid #93c5fd; border-radius: 10px;
        box-shadow: 0 12px 28px rgba(15, 23, 42, 0.16);
        max-height: 260px; overflow-y: auto; z-index: 260;
      }
      .wms-combo-opt {
        padding: 9px 12px; cursor: pointer; border-bottom: 1px solid #f1f5f9;
        display: flex; justify-content: space-between; align-items: center; gap: 10px; font-size: 0.88rem;
      }
      .wms-combo-opt:last-child { border-bottom: none; }
      .wms-combo-opt:hover, .wms-combo-opt.active-hl { background: #eff6ff; color: #1e3a8a; }
      .wms-combo-opt.selected { background: #e0ecff; color: #1e3a8a; font-weight: 700; }
      .wms-combo-opt-left { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .wms-combo-empty { padding: 10px 12px; color: var(--muted); font-size: 0.84rem; text-align: center; }

      /* 公開 7 天前出貨倒數與異常提醒橫幅 */
      .ship-reminder-bar {
        background: linear-gradient(135deg, #fffbeb 0%, #fef3c7 100%);
        border: 2px solid #f59e0b; border-radius: 12px;
        padding: 10px 14px; margin: 0 0 14px;
        box-shadow: 0 4px 12px rgba(245, 158, 11, 0.12);
      }
      .ship-reminder-bar.has-overdue {
        background: linear-gradient(135deg, #fef2f2 0%, #fee2e2 100%);
        border-color: #ef4444;
      }
      .ship-reminder-head { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; }
      .ship-reminder-list { display: flex; gap: 8px; flex-wrap: wrap; margin-top: 8px; }
      .ship-reminder-pill {
        border: 1px solid rgba(15, 23, 42, 0.15); background: #fff; border-radius: 10px;
        padding: 6px 10px; font-size: 0.83rem; cursor: pointer;
        display: inline-flex; align-items: center; gap: 6px; transition: all 0.15s;
        color: var(--text); text-align: left; flex-wrap: wrap;
      }
      .ship-reminder-pill:hover { transform: translateY(-1px); box-shadow: 0 4px 10px rgba(15, 23, 42, 0.12); border-color: var(--primary); }
      .ship-reminder-pill.light-RED, .ship-reminder-pill.light-ISSUE { border-left: 4px solid #dc2626; }
      .ship-reminder-pill.light-YELLOW { border-left: 4px solid #d97706; }
      .ship-reminder-pill.light-GREEN { border-left: 4px solid #16a34a; }

      /* 公開出貨排程月曆 */
      .cal-toolbar { display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 12px; }
      .cal-nav-group { display: flex; align-items: center; gap: 8px; }
      .cal-month-title { font-size: 1.15rem; font-weight: 800; min-width: 132px; text-align: center; }
      .cal-legend { display: flex; gap: 10px; flex-wrap: wrap; font-size: 0.8rem; color: var(--muted); align-items: center; }
      .cal-grid-wrap { overflow-x: auto; }
      .cal-grid {
        display: grid; grid-template-columns: repeat(7, minmax(118px, 1fr));
        border-top: 1px solid var(--border); border-left: 1px solid var(--border);
        border-radius: 10px; overflow: hidden; background: var(--surface);
      }
      .cal-dow {
        background: var(--surface-alt); padding: 8px 6px; text-align: center;
        font-size: 0.82rem; font-weight: 800; color: var(--muted);
        border-right: 1px solid var(--border); border-bottom: 1px solid var(--border);
      }
      .cal-dow.sun { color: #dc2626; }
      .cal-dow.sat { color: #2563eb; }
      .cal-cell {
        min-height: 112px; padding: 6px; border-right: 1px solid var(--border); border-bottom: 1px solid var(--border);
        display: flex; flex-direction: column; gap: 4px; background: #fff;
      }
      .cal-cell.other-month { background: #f8fafc; opacity: 0.58; }
      .cal-cell.is-today { background: #eff6ff; box-shadow: inset 0 0 0 2px #2563eb; }
      .cal-cell.in-week-alert { background: #fffbeb; }
      .cal-day-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 2px; }
      .cal-day-num { font-size: 0.84rem; font-weight: 800; color: var(--text); }
      .cal-cell.is-today .cal-day-num { background: #2563eb; color: #fff; border-radius: 999px; padding: 1px 7px; font-size: 0.78rem; }
      .cal-week-tag { font-size: 0.68rem; font-weight: 700; color: #b45309; background: #fef3c7; padding: 1px 5px; border-radius: 6px; }
      .cal-ev {
        border: 1px solid transparent; border-radius: 7px; padding: 4px 6px;
        font-size: 0.75rem; line-height: 1.3; cursor: pointer; text-align: left;
        transition: all 0.12s; width: 100%; display: block;
      }
      .cal-ev:hover { filter: brightness(0.95); transform: translateY(-1px); }
      .cal-ev.ev-GREEN { background: #dcfce7; border-color: #86efac; color: #166534; }
      .cal-ev.ev-YELLOW { background: #fef3c7; border-color: #fcd34d; color: #92400e; }
      .cal-ev.ev-RED { background: #fee2e2; border-color: #fca5a5; color: #991b1b; }
      .cal-ev.ev-ISSUE { background: #7f1d1d; border-color: #ef4444; color: #fff; }
      .cal-ev.ev-CLOSED { background: #f1f5f9; border-color: #cbd5e1; color: #475569; }
      .cal-ev-top { display: flex; align-items: center; gap: 4px; font-weight: 800; white-space: nowrap; }
      .cal-ev-po { font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .cal-ev-sub { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-weight: 600; opacity: 0.92; }
      body.mode-mobile .cal-grid { grid-template-columns: repeat(7, minmax(92px, 1fr)); }
      body.mode-mobile .cal-cell { min-height: 92px; padding: 4px; }

      .detail-stat-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin: 8px 0; }
      @media (max-width: 520px) { .detail-stat-grid { grid-template-columns: 1fr; } }
      .detail-stat-box {
        background: var(--surface-alt); border: 1px solid var(--border); border-radius: 10px;
        padding: 8px 10px; text-align: center;
      }
      .detail-stat-box .lbl { font-size: 0.75rem; color: var(--muted); }
      .detail-stat-box .val { font-size: 1.08rem; font-weight: 800; margin-top: 2px; }
      .prog-track { height: 7px; background: #e2e8f0; border-radius: 999px; overflow: hidden; margin: 5px 0 8px; }
      .prog-fill { height: 100%; background: var(--primary); transition: width 0.2s; }

      /* BOM 積木編輯器與卡片管理列 */
      .bom-studio { margin-bottom: 18px; border: 2px solid #93c5fd; }
      .bom-studio-grid { display: grid; grid-template-columns: 1.35fr 0.85fr; gap: 16px; margin-top: 12px; }
      @media (max-width: 960px) { .bom-studio-grid { grid-template-columns: 1fr; } }
      body.mode-mobile .bom-studio-grid { grid-template-columns: 1fr; }
      .step-editor-card { background: var(--surface-alt); border: 1px solid #cbd5e1; border-radius: 12px; padding: 12px; margin-bottom: 12px; }
      .step-editor-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 10px; }
      .bom-inp-row { display: grid; grid-template-columns: 1fr 110px auto; gap: 8px; margin-bottom: 6px; align-items: center; }
      .bom-preview-box { background: #f8fafc; border: 1px dashed #94a3b8; border-radius: 12px; padding: 14px; position: sticky; top: 14px; }
      .preview-tree-item { border-left: 2px solid var(--primary); padding-left: 10px; margin: 6px 0 6px 8px; font-size: 0.86rem; }
      .bom-card-admin-bar { display: flex; justify-content: flex-end; gap: 8px; flex-wrap: wrap; margin-top: 12px; padding-top: 10px; border-top: 1px dashed var(--border); }

      tr.tx-voided td { text-decoration: line-through; color: var(--muted); background: #f8fafc; opacity: 0.72; }
      tr.tx-reversal td { background: #fef2f2; color: #991b1b; }

      .subtab-bar { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 14px; }
      .subtab-btn {
        border: 1px solid var(--border); background: var(--surface); border-radius: 999px;
        padding: 7px 14px; font-size: 0.86rem; font-weight: 700; cursor: pointer;
      }
      .subtab-btn.active { background: #7c3aed; color: #fff; border-color: #7c3aed; }
      .subtab-badge {
        display: inline-block; background: #dc2626; color: #fff; border-radius: 999px;
        font-size: 0.7rem; padding: 0 6px; margin-left: 4px; line-height: 1.5;
      }

      .wms-modal-backdrop {
        position: fixed; inset: 0; background: rgba(15, 23, 42, 0.55); z-index: 220;
        display: grid; place-items: center; padding: 16px;
      }
      .wms-modal {
        background: #fff; border-radius: 14px; max-width: 720px; width: 100%;
        padding: 20px; box-shadow: 0 20px 50px rgba(0, 0, 0, 0.25);
        max-height: 90vh; overflow-y: auto;
      }
      .wms-modal.wide { max-width: 960px; }
      .wms-modal h3 { margin: 0 0 8px; }
      .wms-modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; flex-wrap: wrap; }
      .warn-callout { background: #fef2f2; border: 1px solid #fca5a5; color: #991b1b; border-radius: 8px; padding: 9px 12px; font-size: 0.85rem; margin: 8px 0; }
      .info-callout { background: #eff6ff; border: 1px solid #bfdbfe; color: #1e40af; border-radius: 8px; padding: 8px 12px; font-size: 0.84rem; margin: 8px 0; }
      .ok-callout { background: #dcfce7; border: 1px solid #86efac; color: #166534; border-radius: 8px; padding: 8px 12px; font-size: 0.85rem; margin: 8px 0; }
      .yellow-callout { background: #fef3c7; border: 1px solid #fcd34d; color: #92400e; border-radius: 8px; padding: 8px 12px; font-size: 0.85rem; margin: 8px 0; }

      /* 批號追溯：正常出貨資訊改採中性藍／綠色調（移除危言聳聽紅框樣式） */
      #trace-output .wms-trace-calm-box {
        background: #eff6ff !important;
        border: 1px solid #93c5fd !important;
        color: #1e3a8a !important;
        border-radius: 10px !important;
      }
      #trace-output .wms-trace-calm-box * { color: #1e3a8a !important; }
      #trace-output .wms-trace-calm-node {
        background: #ecfdf5 !important;
        border-color: #86efac !important;
        border-left: 4px solid #16a34a !important;
        color: #166534 !important;
      }
      #trace-output .wms-trace-calm-node * { color: #166534 !important; }

      /* V8: 隱藏角色徽章、模擬試算、獨立出貨月曆、重複出貨狀況標題與舊版全域搜尋框 */
      #auth-role-badge { display: none !important; }
      #inv-smart-search, #inv-search { display: none !important; }
      .nav-tab[data-tab="calendar"], .mnav-btn[data-tab="calendar"] { display: none !important; }
      .nav-tab[data-tab="sim"], .mnav-btn[data-tab="sim"], #panel-sim,
      .nav-tab[data-tab="simulation"], .mnav-btn[data-tab="simulation"], #panel-simulation,
      .nav-tab[data-tab="simulator"], .mnav-btn[data-tab="simulator"], #panel-simulator { display: none !important; }
      #panel-readiness > .panel-header { display: none !important; }

      /* V8: 出貨狀況頂部單列（左：總覽/日曆/查詢，右：Excel 導入/新增排程） */
      .readiness-top-bar {
        display: flex; justify-content: space-between; align-items: center;
        gap: 10px; flex-wrap: wrap; margin-bottom: 12px;
      }
      .readiness-sub-switch {
        display: flex; gap: 8px; flex-wrap: wrap; align-items: center;
      }
      .readiness-top-actions {
        display: flex; gap: 8px; flex-wrap: wrap; align-items: center;
      }
      .readiness-sub-btn {
        border: 1px solid var(--border); background: var(--surface); color: var(--text);
        border-radius: 999px; padding: 7px 16px; font-size: 0.88rem; font-weight: 700;
        cursor: pointer; transition: all 0.14s ease;
      }
      .readiness-sub-btn:hover { border-color: #93c5fd; background: #eff6ff; color: #1e3a8a; }
      .readiness-sub-btn.active { background: var(--primary); color: #fff; border-color: var(--primary); }

      /* V8: 關聯跳轉「上一頁」按鈕（用於詳情視窗底部與批號追溯操作列） */
      .wms-rel-back-btn {
        display: inline-flex; align-items: center; gap: 5px;
        background: #fff; border: 1.5px solid #94a3b8; color: #1e293b;
        border-radius: 8px; padding: 6px 13px; font-size: 0.86rem; font-weight: 700;
        cursor: pointer; white-space: nowrap; transition: all 0.14s ease;
      }
      .wms-rel-back-btn:hover { border-color: #2563eb; background: #eff6ff; color: #1d4ed8; }
      .btn-icon-sq {
        min-width: 34px; padding: 4px 8px !important; white-space: nowrap;
        display: inline-flex; align-items: center; justify-content: center;
      }

      /* V7: 表頭單欄搜尋 */
      .th-filterable {
        cursor: pointer; user-select: none; position: relative;
        transition: background 0.12s, color 0.12s; white-space: nowrap;
      }
      .th-filterable:hover { background: #e0ecff !important; color: #1e3a8a !important; }
      .th-filterable.has-filter { background: #dbeafe !important; color: #1d4ed8 !important; }
      .th-filter-ico {
        display: inline-block; font-size: 0.68rem; margin-left: 4px; opacity: 0.45;
      }
      .th-filterable:hover .th-filter-ico, .th-filterable.has-filter .th-filter-ico { opacity: 1; }
      .th-filter-tag {
        display: block; font-size: 0.68rem; font-weight: 700; color: #1d4ed8;
        background: #fff; border: 1px solid #93c5fd; border-radius: 5px;
        padding: 0 5px; margin-top: 2px; max-width: 120px;
        overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      }
      .wms-col-popover {
        position: fixed; z-index: 420; background: #fff;
        border: 1.5px solid #2563eb; border-radius: 12px;
        box-shadow: 0 14px 36px rgba(15, 23, 42, 0.22);
        padding: 10px 12px; width: 254px; max-width: calc(100vw - 24px);
      }
      .wms-col-popover-head {
        display: flex; justify-content: space-between; align-items: center;
        font-size: 0.82rem; font-weight: 800; color: #1e3a8a; margin-bottom: 6px;
      }
      .wms-col-popover-row { display: flex; gap: 6px; align-items: center; }
      .wms-col-popover-row input { flex: 1 1 auto; min-width: 0; }
      .wms-col-popover-row button { flex: 0 0 auto; white-space: nowrap; }
      .col-filter-active-bar {
        display: flex; gap: 6px; flex-wrap: wrap; align-items: center;
        margin: 0 0 8px; font-size: 0.8rem;
      }
      .col-filter-active-bar.hidden { display: none !important; }
      .col-filter-chip {
        display: inline-flex; align-items: center; gap: 5px;
        background: #eff6ff; border: 1px solid #93c5fd; color: #1e3a8a;
        border-radius: 999px; padding: 2px 9px; font-weight: 700;
      }
      .col-filter-chip button {
        border: none; background: transparent; color: #1d4ed8;
        cursor: pointer; font-weight: 800; padding: 0 2px; line-height: 1;
      }

      /* V7: 出貨查詢 INVOICE 上大 / PO#LINE 下小 */
      .ship-search-grid-v7 {
        display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-bottom: 10px;
      }
      .ship-search-grid-v7 input[type="date"] { width: 148px; }
      .ship-inv-main {
        display: inline-block; font-size: 0.98rem; font-weight: 800; color: #1e40af;
        background: #eff6ff; border: 1px solid #bfdbfe; border-radius: 7px;
        padding: 2px 8px; line-height: 1.25; margin-bottom: 3px;
      }
      .ship-inv-main.is-empty {
        background: transparent; border-color: transparent; color: #94a3b8;
        font-weight: 600; padding: 0;
      }
      .ship-po-sub { font-size: 0.78rem; color: #475569; font-weight: 600; }

      /* V7: 訂單詳情出貨數放大 & 批號直達按鈕 */
      .od-ship-qty-row {
        margin-top: 8px; font-size: 1.04rem; font-weight: 700; color: #0f172a;
        display: inline-flex; align-items: baseline; gap: 6px;
        background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 9px;
        padding: 4px 12px;
      }
      .od-ship-qty-row strong { font-size: 1.38rem; font-weight: 800; color: #1d4ed8; }
      .lot-jump-btn {
        border: 1px solid #93c5fd; background: #eff6ff; color: #1d4ed8;
        border-radius: 7px; padding: 3px 9px; font-size: 0.8rem; font-weight: 700;
        font-family: ui-monospace, monospace; cursor: pointer;
        display: inline-flex; align-items: center; gap: 4px;
        transition: all 0.13s ease;
      }
      .lot-jump-btn:hover {
        background: #2563eb; color: #fff; border-color: #2563eb; transform: translateY(-1px);
      }

      /* V17: 批號追溯極簡清爽卡片排版（去除多層框線與重複標籤） */
      .wms-trace-root {
        display: flex; flex-direction: column; gap: 16px;
      }
      .wms-trace-item-card {
        background: #fff;
        border: 1px solid #cbd5e1;
        border-radius: 14px;
        box-shadow: 0 2px 8px rgba(15, 23, 42, 0.05);
        overflow: hidden;
      }
      .wms-trace-item-head {
        display: flex; justify-content: space-between; align-items: center;
        gap: 12px; flex-wrap: wrap;
        padding: 13px 18px;
        background: #f8fafc;
        border-bottom: 1px solid #e2e8f0;
      }
      .wms-trace-item-model {
        font-size: 1.32rem; font-weight: 800; color: #0f172a;
        letter-spacing: 0.01em; line-height: 1.2;
      }
      .wms-trace-stock-group {
        display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
      }
      .wms-trace-stock-pill {
        display: inline-flex; align-items: center; gap: 5px;
        padding: 4px 11px; border-radius: 8px;
        background: #fff; border: 1px solid #e2e8f0;
        font-size: 0.88rem; font-weight: 700; color: #475569;
        font-variant-numeric: tabular-nums;
      }
      .wms-trace-stock-pill.has-qty {
        background: #eff6ff; border-color: #bfdbfe; color: #1e3a8a;
      }
      .wms-trace-stock-pill strong {
        font-size: 0.98rem; font-weight: 800;
      }
      .wms-trace-cols {
        display: grid; grid-template-columns: repeat(2, minmax(0, 1fr));
      }
      @media (max-width: 760px) {
        .wms-trace-cols { grid-template-columns: 1fr; }
      }
      body.mode-mobile .wms-trace-cols { grid-template-columns: 1fr; }
      .wms-trace-col {
        padding: 16px 18px; min-width: 0;
      }
      .wms-trace-col.col-src {
        border-right: 1px solid #e2e8f0;
      }
      @media (max-width: 760px) {
        .wms-trace-col.col-src { border-right: none; border-bottom: 1px solid #e2e8f0; }
      }
      body.mode-mobile .wms-trace-col.col-src { border-right: none; border-bottom: 1px solid #e2e8f0; }
      .wms-trace-col-head {
        display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
        margin-bottom: 12px; font-size: 0.92rem; font-weight: 800; color: #334155;
      }
      .wms-trace-ship-total {
        display: inline-flex; align-items: center; gap: 4px;
        background: #eff6ff; border: 1px solid #bfdbfe; color: #1d4ed8;
        border-radius: 999px; padding: 2px 10px; font-size: 0.8rem; font-weight: 800;
        font-variant-numeric: tabular-nums;
      }
      .wms-trace-src-list, .wms-trace-dst-list {
        display: flex; flex-direction: column; gap: 10px;
      }
      .wms-trace-src-row {
        display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
        background: #fff; border: 1px solid #e2e8f0;
        border-radius: 10px; padding: 10px 14px; font-size: 0.88rem; color: #1e293b;
      }
      .wms-trace-src-left {
        display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0;
      }
      .wms-trace-src-qty {
        font-variant-numeric: tabular-nums; color: #0f172a; white-space: nowrap;
      }
      .wms-trace-src-qty strong { font-size: 0.96rem; font-weight: 800; }
      .wms-trace-src-comps {
        margin-top: 8px; padding-top: 8px; border-top: 1px solid #f1f5f9;
        display: flex; flex-direction: column; gap: 6px; width: 100%;
      }
      .wms-trace-src-comp-row {
        font-size: 0.84rem; color: #334155; display: flex; align-items: center; gap: 7px; flex-wrap: wrap;
      }
      .wms-trace-comp-lot-btn {
        border: 1px solid #bfdbfe; background: #eff6ff; color: #1d4ed8;
        border-radius: 6px; padding: 1px 7px; font-size: 0.77rem; font-weight: 700;
        font-family: ui-monospace, monospace; cursor: pointer;
        transition: all 0.12s ease;
      }
      .wms-trace-comp-lot-btn:hover {
        background: #2563eb; color: #fff; border-color: #2563eb;
      }
      .wms-inv-name-td {
        color: #334155; font-size: 0.84rem; max-width: 260px; word-break: break-word;
      }
      .wms-inv-spec-td {
        font-size: 0.8rem; min-width: 130px; max-width: 240px; word-break: break-word;
      }
      .wms-inv-spec-td .spec-sub {
        margin-top: 0; gap: 4px; flex-direction: column; align-items: flex-start;
      }
      .wms-trace-branch {
        background: #fff; border: 1px solid #e2e8f0;
        border-radius: 10px; overflow: hidden;
      }
      .wms-trace-branch-head {
        display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
        padding: 9px 14px; background: #f8fafc;
      }
      .wms-trace-child-head {
        display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
        font-size: 0.94rem; color: #0f172a; min-width: 0;
      }
      .wms-trace-child-head strong { font-size: 0.98rem; font-weight: 800; }
      .wms-trace-used-pill {
        display: inline-flex; align-items: center;
        background: #ecfdf5; border: 1px solid #a7f3d0; color: #166534;
        border-radius: 999px; padding: 2px 10px; font-size: 0.8rem; font-weight: 800;
        font-variant-numeric: tabular-nums; white-space: nowrap;
      }
      .wms-trace-branch-body {
        padding: 8px 14px; background: #fff; border-top: 1px solid #e2e8f0;
        display: flex; flex-direction: column; gap: 6px;
      }
      .wms-trace-lot-pill {
        display: inline-flex; align-items: center;
        background: #f8fafc; border: 1px solid #e2e8f0; color: #475569;
        border-radius: 6px; padding: 1px 7px; font-size: 0.77rem; font-weight: 700;
        font-family: ui-monospace, monospace;
      }
      .wms-trace-ship-row {
        display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
        padding: 4px 0; font-size: 0.86rem; color: #334155;
      }
      .wms-trace-ship-row + .wms-trace-ship-row {
        border-top: 1px dashed #e2e8f0; padding-top: 7px;
      }
      .wms-trace-ship-row.is-root {
        background: #fff; border: 1px solid #e2e8f0; border-radius: 10px;
        padding: 10px 14px;
      }
      .wms-trace-ship-meta {
        display: flex; align-items: center; gap: 7px; flex-wrap: wrap;
        font-variant-numeric: tabular-nums;
      }
      .wms-trace-ship-meta strong { color: #0f172a; font-weight: 800; }
      .wms-trace-date { color: #64748b; font-size: 0.84rem; }
      .wms-trace-dot { color: #cbd5e1; }
      .wms-trace-ship-inv-btn {
        border: 1px solid #bfdbfe; background: #eff6ff; color: #1d4ed8;
        border-radius: 6px; padding: 2px 9px; font-size: 0.78rem; font-weight: 800;
        font-family: ui-monospace, monospace; cursor: pointer; transition: all 0.12s;
      }
      .wms-trace-ship-inv-btn:hover { background: #2563eb; color: #fff; border-color: #2563eb; }
      .wms-trace-scrap-row {
        display: flex; align-items: center; gap: 7px; flex-wrap: wrap;
        background: #fef2f2; border: 1px solid #fecaca; border-radius: 8px;
        padding: 6px 10px; font-size: 0.84rem; color: #991b1b; font-weight: 600;
      }
      .wms-trace-nested {
        padding-left: 10px; border-left: 2px solid #e2e8f0;
        display: flex; flex-direction: column; gap: 8px;
      }
      .wms-trace-empty {
        color: #94a3b8; font-size: 0.86rem; padding: 4px 2px;
      }
      .wms-trace-order-card {
        background: #fff; border: 2px solid #cbd5e1 !important;
        border-radius: 14px !important; box-shadow: 0 3px 10px rgba(15, 23, 42, 0.06);
        padding: 0 !important; overflow: hidden;
      }
      .wms-trace-order-head {
        padding: 12px 18px;
        background: linear-gradient(180deg, #f8fafc 0%, #f1f5f9 100%);
        font-size: 0.96rem; font-weight: 800; color: #0f172a;
        cursor: pointer; list-style: none;
        display: flex; justify-content: space-between; align-items: center;
        user-select: none;
      }
      .wms-trace-order-head::-webkit-details-marker { display: none; }
      .wms-trace-order-head::after {
        content: '▸'; font-size: 0.95rem; color: #64748b; transition: transform 0.16s ease;
      }
      details.wms-trace-order-card[open] > .wms-trace-order-head {
        border-bottom: 1.5px solid #cbd5e1;
      }
      details.wms-trace-order-card[open] > .wms-trace-order-head::after {
        transform: rotate(90deg); color: #2563eb;
      }
      .wms-trace-order-body {
        padding: 12px 16px;
      }
      .wms-trace-sep { color: #94a3b8; }

      /* V11: 現場登錄低頻欄位收合區 */
      .wms-more-fields {
        border: 1px dashed #cbd5e1; border-radius: 10px;
        background: #f8fafc; padding: 8px 12px; margin: 10px 0 12px;
      }
      .wms-more-fields > summary {
        cursor: pointer; list-style: none; user-select: none;
        font-size: 0.84rem; font-weight: 700; color: #475569;
        display: flex; align-items: center; gap: 6px;
      }
      .wms-more-fields > summary::-webkit-details-marker { display: none; }
      .wms-more-fields > summary::before {
        content: '▸'; font-size: 0.85rem; color: #64748b; transition: transform 0.15s ease;
      }
      .wms-more-fields[open] > summary::before { transform: rotate(90deg); color: #2563eb; }
      .wms-more-fields[open] > summary { margin-bottom: 10px; color: #1e3a8a; }

      /* V7: 批號追溯隱藏不需要的標題與列 */
      .wms-trace-hidden { display: none !important; }
    `;
    document.head.appendChild(style);
  }

  /* ==================== 2. 算式計算機與防抖工具 ==================== */
  function debounce(fn, wait = 120) {
    let timer = null;
    return function (...args) {
      clearTimeout(timer);
      timer = setTimeout(() => fn.apply(this, args), wait);
    };
  }

  function normalizeExpr(raw) {
    return String(raw == null ? '' : raw)
      .replace(/[×＊xX]/g, '*').replace(/[÷／]/g, '/')
      .replace(/＋/g, '+').replace(/[－—]/g, '-')
      .replace(/（/g, '(').replace(/）/g, ')')
      .replace(/[＝=]+$/g, '').replace(/\s+/g, '');
  }

  function hasMathOp(raw) {
    const s = normalizeExpr(raw);
    if (!s) return false;
    return /[+\-*/()]/.test(s.replace(/^[+-]/, '')) || /[=＝]$/.test(String(raw || '').trim());
  }

  function evalMathExpr(raw) {
    const s = normalizeExpr(raw);
    if (!s || !/^[0-9.+\-*/()]+$/.test(s)) return null;
    let pos = 0;

    function parseExpr() {
      let val = parseTerm();
      if (val === null) return null;
      while (pos < s.length && (s[pos] === '+' || s[pos] === '-')) {
        const op = s[pos++];
        const rhs = parseTerm();
        if (rhs === null) return null;
        val = op === '+' ? val + rhs : val - rhs;
      }
      return val;
    }
    function parseTerm() {
      let val = parseFactor();
      if (val === null) return null;
      while (pos < s.length && (s[pos] === '*' || s[pos] === '/')) {
        const op = s[pos++];
        const rhs = parseFactor();
        if (rhs === null) return null;
        if (op === '/') { if (Math.abs(rhs) < 1e-12) return null; val = val / rhs; }
        else val = val * rhs;
      }
      return val;
    }
    function parseFactor() {
      if (pos >= s.length) return null;
      if (s[pos] === '+') { pos++; return parseFactor(); }
      if (s[pos] === '-') { pos++; const v = parseFactor(); return v === null ? null : -v; }
      if (s[pos] === '(') {
        pos++;
        const v = parseExpr();
        if (v === null || s[pos] !== ')') return null;
        pos++;
        return v;
      }
      const start = pos;
      let dots = 0;
      while (pos < s.length && ((s[pos] >= '0' && s[pos] <= '9') || s[pos] === '.')) {
        if (s[pos] === '.') dots++;
        pos++;
      }
      if (pos === start || dots > 1) return null;
      const token = s.slice(start, pos);
      if (token === '.') return null;
      const n = Number(token);
      return Number.isFinite(n) ? n : null;
    }

    const res = parseExpr();
    if (res === null || pos !== s.length || !Number.isFinite(res)) return null;
    return Math.round(res * 10000) / 10000;
  }

  function parseNumOrExpr(raw, fallback = 0) {
    const val = evalMathExpr(raw);
    return val === null ? fallback : val;
  }

  let calcTipEl = null;
  function getCalcTipEl() {
    if (!calcTipEl) {
      calcTipEl = document.getElementById('wms-calc-tip');
      if (!calcTipEl) {
        calcTipEl = document.createElement('div');
        calcTipEl.id = 'wms-calc-tip';
        calcTipEl.style.cssText =
          'position:fixed; z-index:9999; pointer-events:none; display:none;' +
          'background:#0f172a; color:#fff; padding:4px 10px; border-radius:8px;' +
          'font-size:0.82rem; font-weight:700; box-shadow:0 6px 18px rgba(15,23,42,0.22);';
        document.body.appendChild(calcTipEl);
      }
    }
    return calcTipEl;
  }

  function showCalcTip(input) {
    const tip = getCalcTipEl();
    if (!hasMathOp(input.value)) { tip.style.display = 'none'; return; }
    const val = evalMathExpr(input.value);
    tip.textContent = val === null ? '計算中...' : `= ${val} (Enter)`;
    tip.style.background = val === null ? '#9a3412' : '#1e3a8a';
    const rect = input.getBoundingClientRect();
    tip.style.left = Math.max(8, rect.left) + 'px';
    tip.style.top = (rect.bottom + 4) + 'px';
    tip.style.display = 'block';
  }

  function hideCalcTip() { if (calcTipEl) calcTipEl.style.display = 'none'; }

  function resolveMathInput(input) {
    if (!input) return true;
    const raw = input.value.trim();
    input.setCustomValidity('');
    if (!raw) return true;
    const val = evalMathExpr(raw);
    if (val === null) { input.setCustomValidity('請輸入數字或算式'); return false; }
    if (input.dataset.calcMin !== '' && val < Number(input.dataset.calcMin)) {
      input.value = String(val); input.setCustomValidity(`不可小於 ${input.dataset.calcMin}`); return false;
    }
    if (input.dataset.calcMax !== '' && val > Number(input.dataset.calcMax)) {
      input.value = String(val); input.setCustomValidity(`不可大於 ${input.dataset.calcMax}`); return false;
    }
    const nextStr = String(val);
    if (input.value !== nextStr) {
      input.value = nextStr;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return true;
  }

  function resolveAllCalcInputs(root = document) {
    if (!root || !root.querySelectorAll) return true;
    for (const inp of root.querySelectorAll('input[data-wms-calc="1"]')) {
      if (inp.disabled || inp.readOnly || inp.closest('.hidden')) continue;
      if (!resolveMathInput(inp)) { inp.reportValidity(); return false; }
    }
    hideCalcTip();
    return true;
  }

  function enhanceNumberInput(input) {
    if (!input || input.tagName !== 'INPUT' || input.type !== 'number' || input.dataset.wmsCalc === '1') return;
    input.dataset.wmsCalc = '1';
    input.dataset.calcMin = input.getAttribute('min') || '';
    input.dataset.calcMax = input.getAttribute('max') || '';
    input.type = 'text';
    input.removeAttribute('min'); input.removeAttribute('max'); input.removeAttribute('step');
    input.autocomplete = 'off';
    if (!input.title) input.title = '可打算式如 9*10';

    input.addEventListener('input', () => { input.setCustomValidity(''); showCalcTip(input); });
    input.addEventListener('focus', () => showCalcTip(input));
    input.addEventListener('blur', () => { hideCalcTip(); resolveMathInput(input); });
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter' && hasMathOp(input.value)) {
        e.preventDefault();
        if (resolveMathInput(input)) hideCalcTip();
        else input.reportValidity();
      }
    });
  }

  function bindGlobalCalcSubmitGuard() {
    if (window.__wmsCalcSubmitBound) return;
    window.__wmsCalcSubmitBound = true;
    document.addEventListener('submit', e => {
      const form = e.target;
      if (form && form.querySelectorAll && !resolveAllCalcInputs(form)) {
        e.preventDefault();
        e.stopImmediatePropagation();
      }
    }, true);
  }

  /* ==================== 3. 相似搜尋、拼字距離與智慧下拉選單 ==================== */
  function normalizeFuzzy(str) {
    return String(str == null ? '' : str).toLowerCase().replace(/[\s\-_\/\\.,#()（）\[\]]+/g, '');
  }

  function levenshteinDist(a, b) {
    const s1 = String(a || ''), s2 = String(b || '');
    if (s1 === s2) return 0;
    const m = s1.length, n = s2.length;
    if (m === 0) return n;
    if (n === 0) return m;
    let prev = Array.from({ length: n + 1 }, (_, i) => i);
    for (let i = 1; i <= m; i++) {
      const curr = [i];
      for (let j = 1; j <= n; j++) {
        const cost = s1[i - 1] === s2[j - 1] ? 0 : 1;
        curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      }
      prev = curr;
    }
    return prev[n];
  }

  function isLikelyTypoPair(codeA, codeB) {
    if (!codeA || !codeB || codeA === codeB) return false;
    const numsA = (String(codeA).match(/\d+/g) || []).join(',');
    const numsB = (String(codeB).match(/\d+/g) || []).join(',');
    if (numsA !== numsB) return false;
    const alphaA = String(codeA).toLowerCase().replace(/[^a-z]/g, '');
    const alphaB = String(codeB).toLowerCase().replace(/[^a-z]/g, '');
    if (alphaA.length < 3 || alphaB.length < 3 || alphaA === alphaB) return false;
    if (Math.abs(alphaA.length - alphaB.length) > 2) return false;
    const d = levenshteinDist(alphaA, alphaB);
    return d >= 1 && d <= 2;
  }

  function matchMultiKeywords(haystack, query) {
    const tokens = String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return true;
    const rawH = String(haystack || '').toLowerCase();
    const fuzzyH = normalizeFuzzy(haystack);
    return tokens.every(t => {
      const ft = normalizeFuzzy(t);
      return rawH.includes(t) || (ft && fuzzyH.includes(ft));
    });
  }

  function scorePrimaryMatch(primaryText, query) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return 0;
    const raw = String(primaryText || '').trim().toLowerCase();
    const fRaw = normalizeFuzzy(raw);
    const fQ = normalizeFuzzy(q);
    if (raw === q || (fQ && fRaw === fQ)) return 0;
    if (raw.startsWith(q) || (fQ && fRaw.startsWith(fQ))) return 1;
    if (raw.includes(q) || (fQ && fRaw.includes(fQ))) return 2;
    const tokens = q.split(/\s+/).filter(Boolean);
    if (tokens.length > 1 && tokens.every(t => {
      const ft = normalizeFuzzy(t);
      return raw.includes(t) || (ft && fRaw.includes(ft));
    })) return 2;
    return 3;
  }

  function parseOptionStyle(rawText) {
    let text = String(rawText || '').trim();
    let badge = '', badgeCls = 'badge-raw';
    const bracketMatch = text.match(/^(.*?)［([^］]+)］$/);
    if (bracketMatch) {
      text = bracketMatch[1].trim();
      badge = bracketMatch[2].trim();
      badgeCls = /-\d/.test(badge) ? 'badge-red' : (/[1-9]/.test(badge) ? 'badge-green' : 'badge-raw');
    } else {
      const parenMatch = text.match(/^(.*?)\s*\((RAW|SEMI|FG|已建BOM|尚未建檔)\)$/i);
      if (parenMatch) {
        text = parenMatch[1].trim();
        badge = parenMatch[2];
        const up = badge.toUpperCase();
        badgeCls = up === 'FG' ? 'badge-fg' : (up === 'SEMI' ? 'badge-semi' : (badge === '已建BOM' ? 'badge-green' : 'badge-raw'));
      }
    }
    let boldHead = text, tail = '';
    const sepIdx = text.indexOf(' — ');
    if (sepIdx !== -1) {
      boldHead = text.slice(0, sepIdx).trim();
      const rest = text.slice(sepIdx + 3).trim();
      tail = (rest && rest !== boldHead) ? ` — ${rest}` : '';
    }
    return { boldHead, tail, badge, badgeCls };
  }

  function mountSearchCombo(container, config = {}) {
    if (!container) return null;
    let options = Array.isArray(config.options) ? config.options.slice() : [];
    let currentVal = config.value != null ? String(config.value) : '';
    const allowCustom = Boolean(config.allowCustom);
    const placeholder = config.placeholder || (allowCustom ? '選擇或輸入' : '🔍 搜尋...');
    const emptyHint = config.emptyHint || (allowCustom ? '直接輸入批號' : '查無項目');
    const onChange = typeof config.onChange === 'function' ? config.onChange : null;

    container.innerHTML = `
      <div class="wms-combo">
        <input type="text"
          ${config.inputId ? `id="${E.escapeHtml(config.inputId)}"` : ''}
          class="input wms-combo-input ${E.escapeHtml(config.inputClass || '')}"
          placeholder="${E.escapeHtml(placeholder)}"
          ${config.required ? 'required' : ''}
          autocomplete="off" />
        <button type="button" class="wms-combo-clear hidden" title="清除">✕</button>
        <span class="wms-combo-arrow" title="展開清單">▼</span>
        <div class="wms-combo-menu hidden"></div>
      </div>`;

    const input = container.querySelector('.wms-combo-input');
    const clearBtn = container.querySelector('.wms-combo-clear');
    const arrowBtn = container.querySelector('.wms-combo-arrow');
    const menu = container.querySelector('.wms-combo-menu');

    let hlIndex = -1, matchedCache = [], justFocused = false;
    const findOpt = (v) => options.find(o => o.value === v);
    const syncClear = () => clearBtn.classList.toggle('hidden', !input.value || input.disabled);
    const closeMenu = () => { menu.classList.add('hidden'); hlIndex = -1; };

    const setValueInternal = (val, silent = true, pickedOpt = null) => {
      currentVal = val != null ? String(val) : '';
      const opt = pickedOpt || findOpt(currentVal);
      input.value = allowCustom ? currentVal : (opt ? (opt.display || opt.value) : currentVal);
      syncClear();
      if (!silent && onChange) onChange(currentVal, opt || null);
    };

    const renderMenu = (filterText) => {
      matchedCache = options.filter(o => matchMultiKeywords(o.searchText || `${o.value} ${o.label || ''} ${o.sub || ''} ${o.badge || ''} ${o.display || ''}`, filterText));
      if (String(filterText || '').trim()) {
        matchedCache = matchedCache
          .map((o, i) => ({ o, i, s: scorePrimaryMatch(o.label != null ? o.label : o.value, filterText) }))
          .sort((a, b) => a.s - b.s || a.i - b.i)
          .map(x => x.o);
      }
      hlIndex = -1;
      if (matchedCache.length === 0) {
        const msg = filterText ? (allowCustom ? `使用「${E.escapeHtml(filterText)}」` : `查無「${E.escapeHtml(filterText)}」`) : E.escapeHtml(emptyHint);
        menu.innerHTML = `<div class="wms-combo-empty">${msg}</div>`;
      } else {
        menu.innerHTML = matchedCache.slice(0, 80).map((o, idx) => `
          <div class="wms-combo-opt ${o.value === currentVal ? 'selected' : ''}" data-cidx="${idx}">
            <span class="wms-combo-opt-left"><strong>${E.escapeHtml(o.label != null ? o.label : o.value)}</strong>${o.sub ? `<span class="muted">${E.escapeHtml(o.sub)}</span>` : ''}</span>
            ${o.badge ? `<span class="badge ${o.badgeCls || 'badge-raw'}">${E.escapeHtml(o.badge)}</span>` : ''}
          </div>`).join('');
        menu.querySelectorAll('.wms-combo-opt').forEach(item => {
          item.addEventListener('mousedown', e => {
            e.preventDefault();
            const picked = matchedCache[Number(item.dataset.cidx)];
            if (picked) { setValueInternal(picked.value, false, picked); closeMenu(); input.dispatchEvent(new Event('input', { bubbles: true })); }
          });
        });
      }
      menu.classList.remove('hidden');
    };

    input.addEventListener('focus', () => { if (!input.disabled) { justFocused = true; input.select(); renderMenu(''); syncClear(); } });
    input.addEventListener('mouseup', e => { if (justFocused) { e.preventDefault(); justFocused = false; } });
    input.addEventListener('click', () => { if (!input.disabled && menu.classList.contains('hidden')) { input.select(); renderMenu(''); } });
    arrowBtn.addEventListener('mousedown', e => { e.preventDefault(); if (input.disabled) return; if (menu.classList.contains('hidden')) { input.focus(); renderMenu(''); } else closeMenu(); });
    input.addEventListener('input', () => { if (allowCustom) { currentVal = input.value.trim(); if (onChange) onChange(currentVal, findOpt(currentVal) || null); } renderMenu(input.value); syncClear(); });
    input.addEventListener('keydown', e => {
      const isOpen = !menu.classList.contains('hidden');
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (!isOpen) renderMenu('');
        const items = menu.querySelectorAll('.wms-combo-opt');
        if (items.length) { hlIndex = Math.min(items.length - 1, hlIndex + 1); items.forEach((el, i) => el.classList.toggle('active-hl', i === hlIndex)); items[hlIndex].scrollIntoView({ block: 'nearest' }); }
      } else if (e.key === 'ArrowUp' && isOpen) {
        e.preventDefault();
        const items = menu.querySelectorAll('.wms-combo-opt');
        if (items.length) { hlIndex = Math.max(0, hlIndex - 1); items.forEach((el, i) => el.classList.toggle('active-hl', i === hlIndex)); items[hlIndex].scrollIntoView({ block: 'nearest' }); }
      } else if (e.key === 'Enter' && isOpen) {
        e.preventDefault();
        if (hlIndex >= 0 && matchedCache[hlIndex]) setValueInternal(matchedCache[hlIndex].value, false, matchedCache[hlIndex]);
        else if (!allowCustom && matchedCache.length > 0) setValueInternal(matchedCache[0].value, false, matchedCache[0]);
        else if (allowCustom) setValueInternal(input.value.trim(), false);
        closeMenu();
      } else if (e.key === 'Escape') { closeMenu(); if (!allowCustom) setValueInternal(currentVal, true); }
    });
    clearBtn.addEventListener('mousedown', e => { e.preventDefault(); input.value = ''; if (allowCustom) { currentVal = ''; if (onChange) onChange('', null); } input.focus(); renderMenu(''); syncClear(); });
    input.addEventListener('blur', () => {
      setTimeout(() => {
        closeMenu();
        const typed = input.value.trim();
        if (allowCustom) { currentVal = typed; syncClear(); }
        else {
          const exact = options.find(o => o.value.toLowerCase() === typed.toLowerCase() || (o.display && o.display === typed));
          if (exact) setValueInternal(exact.value, false, exact);
          else setValueInternal(currentVal, true);
        }
      }, 150);
    });

    setValueInternal(currentVal, true);
    return {
      input,
      getValue: () => allowCustom ? input.value.trim() : currentVal,
      setValue: (v, silent = true) => setValueInternal(v, silent),
      setOptions: (newOpts) => { options = Array.isArray(newOpts) ? newOpts.slice() : []; if (!menu.classList.contains('hidden')) renderMenu(''); }
    };
  }

  function enhanceSelectElement(select) {
    if (!select || select.tagName !== 'SELECT' || select.dataset.wmsSearchEnhanced === '1' || select.dataset.noSearch === '1' || !select.parentNode) return;
    select.dataset.wmsSearchEnhanced = '1';
    const wasRequired = select.required;
    select.required = false;

    const wrap = document.createElement('div');
    wrap.className = 'wms-combo';
    select.parentNode.insertBefore(wrap, select);
    wrap.appendChild(select);
    select.classList.add('wms-native-hidden');

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'input wms-combo-input';
    input.placeholder = '🔍 搜尋...';
    input.autocomplete = 'off';
    if (wasRequired) input.required = true;

    const clearBtn = document.createElement('button');
    clearBtn.type = 'button'; clearBtn.className = 'wms-combo-clear hidden'; clearBtn.textContent = '✕';
    const arrow = document.createElement('span');
    arrow.className = 'wms-combo-arrow'; arrow.textContent = '▼';
    const menu = document.createElement('div');
    menu.className = 'wms-combo-menu hidden';

    wrap.appendChild(input); wrap.appendChild(clearBtn); wrap.appendChild(arrow); wrap.appendChild(menu);

    let hlIndex = -1, currentMatches = [], isMenuOpen = false, justFocused = false;
    const nativeValDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
    const getNativeVal = () => (nativeValDesc && nativeValDesc.get) ? nativeValDesc.get.call(select) : select.value;
    const setNativeVal = (v) => { if (nativeValDesc && nativeValDesc.set) nativeValDesc.set.call(select, v); else select.value = v; };
    const getSelectedOptionText = () => (select.selectedIndex >= 0 && select.options[select.selectedIndex]) ? select.options[select.selectedIndex].textContent.trim() : '';
    const updateClearVisibility = () => clearBtn.classList.toggle('hidden', !input.value || select.disabled);
    const syncFromSelect = () => { input.disabled = select.disabled; if (document.activeElement !== input) input.value = getSelectedOptionText(); updateClearVisibility(); };

    try {
      if (nativeValDesc && nativeValDesc.configurable) {
        Object.defineProperty(select, 'value', { configurable: true, get() { return getNativeVal(); }, set(v) { setNativeVal(v); syncFromSelect(); } });
      }
    } catch {}

    const closeMenu = (restoreText = true) => { isMenuOpen = false; hlIndex = -1; menu.classList.add('hidden'); if (restoreText) { input.value = getSelectedOptionText(); updateClearVisibility(); } };
    const commitOption = (val) => {
      const prevVal = getNativeVal();
      setNativeVal(val); input.value = getSelectedOptionText(); closeMenu(false); updateClearVisibility();
      if (prevVal !== val) select.dispatchEvent(new Event('change', { bubbles: true }));
      select.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const highlightItem = (idx) => {
      const items = menu.querySelectorAll('.wms-combo-opt');
      items.forEach(el => el.classList.remove('active-hl'));
      if (idx >= 0 && idx < items.length) { hlIndex = idx; items[idx].classList.add('active-hl'); items[idx].scrollIntoView({ block: 'nearest' }); }
    };

    const renderMenu = (filterText) => {
      const curVal = getNativeVal();
      const opts = Array.from(select.options).map(o => ({ value: o.value, text: o.textContent.trim(), extra: o.dataset.search || '', disabled: o.disabled }));
      currentMatches = opts.filter(o => matchMultiKeywords(`${o.value} ${o.text} ${o.extra}`, filterText));
      if (String(filterText || '').trim()) {
        currentMatches = currentMatches
          .map((o, i) => ({ o, i, s: scorePrimaryMatch(o.value || parseOptionStyle(o.text).boldHead, filterText) }))
          .sort((a, b) => a.s - b.s || a.i - b.i)
          .map(x => x.o);
      }
      hlIndex = -1;
      if (currentMatches.length === 0) {
        menu.innerHTML = `<div class="wms-combo-empty">查無「${E.escapeHtml(filterText)}」</div>`;
      } else {
        menu.innerHTML = currentMatches.slice(0, 80).map((o, idx) => {
          const p = parseOptionStyle(o.text);
          return `
            <div class="wms-combo-opt ${o.value === curVal ? 'selected' : ''}" data-opt-idx="${idx}">
              <span class="wms-combo-opt-left"><strong>${E.escapeHtml(p.boldHead)}</strong><span class="muted">${E.escapeHtml(p.tail)}</span></span>
              ${p.badge ? `<span class="badge ${p.badgeCls}">${E.escapeHtml(p.badge)}</span>` : ''}
            </div>`;
        }).join('');
        menu.querySelectorAll('.wms-combo-opt').forEach(el => {
          el.addEventListener('mousedown', e => {
            e.preventDefault();
            const picked = currentMatches[Number(el.dataset.optIdx)];
            if (picked && !picked.disabled) commitOption(picked.value);
          });
        });
      }
      isMenuOpen = true;
      menu.classList.remove('hidden');
    };

    input.addEventListener('focus', () => { if (!select.disabled) { justFocused = true; input.select(); renderMenu(''); updateClearVisibility(); } });
    input.addEventListener('mouseup', e => { if (justFocused) { e.preventDefault(); justFocused = false; } });
    input.addEventListener('click', () => { if (!select.disabled && !isMenuOpen) { input.select(); renderMenu(''); } });
    arrow.addEventListener('mousedown', e => { e.preventDefault(); if (select.disabled) return; if (!isMenuOpen) { input.focus(); renderMenu(''); } else closeMenu(true); });
    input.addEventListener('input', () => { renderMenu(input.value); updateClearVisibility(); });
    input.addEventListener('keydown', e => {
      if (e.key === 'ArrowDown') { e.preventDefault(); if (!isMenuOpen) renderMenu(''); highlightItem(Math.min(currentMatches.length - 1, hlIndex + 1)); }
      else if (e.key === 'ArrowUp' && isMenuOpen) { e.preventDefault(); highlightItem(Math.max(0, hlIndex - 1)); }
      else if (e.key === 'Enter' && isMenuOpen) {
        e.preventDefault();
        const pickIdx = hlIndex >= 0 ? hlIndex : (currentMatches.length > 0 ? 0 : -1);
        if (pickIdx >= 0 && currentMatches[pickIdx] && !currentMatches[pickIdx].disabled) commitOption(currentMatches[pickIdx].value);
      } else if (e.key === 'Escape') { closeMenu(true); input.blur(); }
    });
    input.addEventListener('blur', () => {
      setTimeout(() => {
        if (!isMenuOpen) { input.value = getSelectedOptionText(); updateClearVisibility(); return; }
        const typed = input.value.trim();
        const exact = Array.from(select.options).find(o => o.value.toLowerCase() === typed.toLowerCase() || o.textContent.trim() === typed);
        if (exact && exact.value !== getNativeVal()) commitOption(exact.value);
        else closeMenu(true);
      }, 150);
    });
    clearBtn.addEventListener('mousedown', e => { e.preventDefault(); input.value = ''; input.focus(); renderMenu(''); updateClearVisibility(); });
    select.addEventListener('change', () => syncFromSelect());

    const optObs = new MutationObserver(() => { syncFromSelect(); if (isMenuOpen) renderMenu(''); });
    optObs.observe(select, { childList: true, attributes: true, attributeFilter: ['disabled'] });
    syncFromSelect();
  }

  function scanAndEnhanceAllControls(root = document) {
    if (!root || !root.querySelectorAll) return;
    if (root.tagName === 'SELECT') { enhanceSelectElement(root); return; }
    if (root.tagName === 'INPUT') { enhanceNumberInput(root); return; }
    root.querySelectorAll('select').forEach(enhanceSelectElement);
    root.querySelectorAll('input[type="number"]').forEach(enhanceNumberInput);
  }

  /* ==================== 4. 日期、圖料號、庫存查表與防呆共用工具 ==================== */
  function parseLocalYmd(ymd) {
    const m = String(ymd || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
    return m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
  }

  function formatLocalYmd(d) {
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function localTodayStr(offsetDays = 0) {
    const d = new Date();
    d.setDate(d.getDate() + offsetDays);
    return formatLocalYmd(d);
  }

  function diffDaysFromToday(ymd) {
    const target = parseLocalYmd(ymd);
    if (!target) return null;
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    return Math.round((target.getTime() - today.getTime()) / 86400000);
  }

  function formatCountdownBadge(ymd, isClosed = false, isIssue = false) {
    if (isIssue) return `<span class="badge badge-red">⚠️ 異常</span>`;
    if (isClosed) return `<span class="badge badge-blue">✅ 已出貨</span>`;
    const diff = diffDaysFromToday(ymd);
    if (diff === null) return `<span class="badge badge-raw">待排期</span>`;
    if (diff < 0) return `<span class="badge badge-red">🚨 逾期 ${Math.abs(diff)} 天</span>`;
    if (diff === 0) return `<span class="badge badge-red">🔥 今天</span>`;
    if (diff <= 7) return `<span class="badge badge-yellow">🔔 倒數 ${diff} 天</span>`;
    return `<span class="badge badge-blue">剩 ${diff} 天</span>`;
  }

  function sanitizeFirebaseKey(raw) {
    return String(raw || '').trim().replace(/[.$#\[\]\/\s]+/g, '-').replace(/^-+|-+$/g, '');
  }

  function formatItemSpecHtml(it) {
    if (!it) return '';
    const parts = [];
    if (it.drawingNo) parts.push(`<span class="spec-pill">圖:${E.escapeHtml(it.drawingNo)}</span>`);
    if (it.partNo) parts.push(`<span class="spec-pill">料:${E.escapeHtml(it.partNo)}</span>`);
    return parts.length ? `<div class="spec-sub">${parts.join('')}</div>` : '';
  }

  function formatItemSpecInline(it) {
    if (!it) return '';
    const parts = [];
    if (it.drawingNo) parts.push(`圖:${it.drawingNo}`);
    if (it.partNo) parts.push(`料:${it.partNo}`);
    return parts.length ? ` (${parts.join(' / ')})` : '';
  }

  function findItemByCodeOrSpec(model, drawingNo, partNo) {
    const items = S.items || {};
    const m = String(model || '').trim();
    const d = String(drawingNo || '').trim().toLowerCase();
    const p = String(partNo || '').trim().toLowerCase();
    if (m && items[m]) return m;
    const codes = Object.keys(items);
    if (m) { const ci = codes.find(c => c.toLowerCase() === m.toLowerCase()); if (ci) return ci; }
    if (d) { const byD = codes.find(c => items[c] && String(items[c].drawingNo || '').trim().toLowerCase() === d); if (byD) return byD; }
    if (p) { const byP = codes.find(c => items[c] && String(items[c].partNo || '').trim().toLowerCase() === p); if (byP) return byP; }
    return null;
  }

  function getOrderNo(sc) {
    if (!sc) return '';
    if (sc.poNumber && String(sc.poNumber).trim()) return String(sc.poNumber).trim();
    if (sc.orderNo && String(sc.orderNo).trim()) return String(sc.orderNo).trim();
    return String(sc.schedId || '').trim();
  }

  function selectHasValue(sel, val) {
    return Boolean(sel && val && Array.from(sel.options).some(o => o.value === val));
  }

  function isWhExcelManagedItem(itemCode) {
    const it = itemCode && S.items && S.items[itemCode];
    return Boolean(it && it.whManagedByExcel);
  }

  function isWhExcelSyncedLot(itemCode, lotNo) {
    if (!itemCode || !lotNo) return false;
    if (lotNo === 'WH-前期餘額') return true;
    ensureIndexes();
    return Idx.whExcelLots.has(`${itemCode}||${String(lotNo).trim()}`);
  }

  function getAvailableLotsForItem(itemCode, location = 'FLOOR') {
    ensureIndexes();
    const map = location === 'WH' ? Idx.whLotsByItem : Idx.flLotsByItem;
    const arr = map.get(itemCode);
    return arr ? arr.map(x => ({ lotNo: x.lotNo, qty: x.qty })) : [];
  }

  function getScheduleDeliveredToWhQty(schedId) {
    if (!schedId) return 0;
    ensureIndexes();
    return Idx.deliveredToWhBySched.get(schedId) || 0;
  }

  function getOutboundQtyForSched(schedId) {
    if (!schedId) return 0;
    ensureIndexes();
    return Idx.outboundQtyBySched.get(schedId) || 0;
  }

  function getSmartLotOptions(itemCode, primaryLoc = 'FLOOR', includeHistory = true) {
    if (!itemCode) return [];
    ensureIndexes();
    const primaryLabel = primaryLoc === 'WH' ? '🏬庫房' : '🏭現場';
    const otherLoc = primaryLoc === 'WH' ? 'FLOOR' : 'WH';
    const otherLabel = otherLoc === 'WH' ? '🏬庫房' : '🏭現場';
    const primaryArr = (primaryLoc === 'WH' ? Idx.whLotsByItem.get(itemCode) : Idx.flLotsByItem.get(itemCode)) || [];
    const otherArr = (otherLoc === 'WH' ? Idx.whLotsByItem.get(itemCode) : Idx.flLotsByItem.get(itemCode)) || [];

    const seen = new Set();
    const posOpts = [], negOpts = [], otherOpts = [], histOpts = [];

    for (let i = 0; i < primaryArr.length; i++) {
      const { lotNo, qty } = primaryArr[i];
      seen.add(lotNo);
      const opt = {
        value: lotNo, label: lotNo, display: lotNo, qty, isPrimaryPos: qty > 0,
        badge: `${primaryLabel} ${qty}`,
        badgeCls: qty > 0 ? 'badge-green' : 'badge-red',
        searchText: `${lotNo} ${itemCode} ${qty}`.toLowerCase()
      };
      if (qty > 0) posOpts.push(opt); else negOpts.push(opt);
    }

    if (includeHistory) {
      for (let i = 0; i < otherArr.length; i++) {
        const { lotNo, qty: oQty } = otherArr[i];
        if (seen.has(lotNo)) continue;
        seen.add(lotNo);
        otherOpts.push({ value: lotNo, label: lotNo, display: lotNo, qty: 0, isPrimaryPos: false, badge: `${otherLabel} ${oQty}`, badgeCls: 'badge-blue', searchText: `${lotNo} ${itemCode}`.toLowerCase() });
      }
      const histArr = Idx.histLotsByItem.get(itemCode) || [];
      for (let i = 0; i < histArr.length && histOpts.length < 15; i++) {
        const lotNo = histArr[i];
        if (seen.has(lotNo)) continue;
        seen.add(lotNo);
        histOpts.push({ value: lotNo, label: lotNo, display: lotNo, qty: 0, isPrimaryPos: false, badge: '歷史批號', badgeCls: 'badge-raw', searchText: `${lotNo} ${itemCode}`.toLowerCase() });
      }
    }
    return [...posOpts, ...negOpts, ...otherOpts, ...histOpts];
  }

  function confirmNegativeLotGuard(checks, actionLabel = '扣帳') {
    const warnings = [];
    (checks || []).forEach(ch => {
      if (!ch || !ch.itemCode || !ch.lotNo) return;
      const q = E.roundQty(Number(ch.deductQty) || 0);
      if (q <= 0.0001) return;
      const loc = ch.location === 'WH' ? 'WH' : 'FLOOR';
      const locTxt = loc === 'WH' ? '🏬庫房' : '🏭現場';
      const map = loc === 'WH' ? (S.computed.whLots || {}) : (S.computed.lots || {});
      const avail = E.roundQty(map[`${ch.itemCode}||${ch.lotNo}`] || 0);
      if (q > avail + 0.0001) {
        const after = E.roundQty(avail - q);
        const posOthers = getAvailableLotsForItem(ch.itemCode, loc)
          .filter(l => l.qty > 0.0001 && l.lotNo !== ch.lotNo)
          .slice(0, 3)
          .map(l => `${l.lotNo}(餘${l.qty})`);
        warnings.push(
          `• ${ch.itemCode} [${ch.lotNo}] 剩 ${avail}，扣 ${q} 變 ${after}` +
          (posOthers.length ? `\n  👉 可改選：${posOthers.join('、')}` : '')
        );
      }
    });
    if (warnings.length === 0) return true;
    return confirm(
      `⚠️ 數量不足：\n${warnings.join('\n')}\n\n仍要強制${actionLabel}？`
    );
  }

  function autoAllocateFifoFromList(availList, requiredQty) {
    const pos = availList.filter(l => l.qty > 0);
    const allocs = [];
    let remain = E.roundQty(requiredQty);
    for (const l of pos) {
      if (remain <= 0.0001) break;
      const take = E.roundQty(Math.min(l.qty, remain));
      allocs.push({ lotNo: l.lotNo, qty: take });
      remain = E.roundQty(remain - take);
    }
    if (remain > 0.0001) {
      if (allocs.length > 0) allocs[allocs.length - 1].qty = E.roundQty(allocs[allocs.length - 1].qty + remain);
      else allocs.push({ lotNo: '無批號', qty: remain });
    }
    return allocs;
  }

  function emailToKey(email) { return String(email || '').trim().toLowerCase().replace(/\./g, ','); }
  let _idLastSec = '';
  let _idSeq = 0;
  function genId() {
    const d = new Date();
    const pad = n => String(n).padStart(2, '0');
    const secKey = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    if (secKey === _idLastSec) _idSeq++;
    else { _idLastSec = secKey; _idSeq = 1; }
    return `${secKey}-${String(_idSeq).padStart(2, '0')}`;
  }
  function serverNow() { return (!S.isDemoMode && typeof firebase !== 'undefined' && firebase.database && firebase.database.ServerValue) ? firebase.database.ServerValue.TIMESTAMP : Date.now(); }
  function ensureFirebaseRefs() {
    if (S.isDemoMode || typeof firebase === 'undefined' || !firebase.apps || !firebase.apps.length) return;
    if (!S.db) S.db = firebase.database();
    if (!S.authInstance) S.authInstance = firebase.auth();
  }
  function formatLocationFlow(tx) {
    const effType = tx.txType === 'REVERSAL' ? tx.reversalOfType : tx.txType;
    if (effType === 'TRANSFER') return tx.transferDir === 'WH_TO_FLOOR' ? '🏬庫房➔🏭現場' : '🏭現場➔🏬庫房';
    if (effType === 'WORKLOG') return (tx.isFinalStep && tx.location === 'WH') ? '🏭加工➔🏬庫房' : '🏭現場';
    return tx.location === 'WH' ? '🏬庫房' : '🏭現場';
  }
  function formatOrderTag(tx) {
    const parts = [];
    if (tx.poNumber) parts.push(`PO:${tx.poNumber}${tx.poLine ? '#' + tx.poLine : ''}`);
    else if (tx.schedId) {
      const sc = S.schedules && S.schedules[tx.schedId];
      parts.push(`訂單:${sc ? getOrderNo(sc) : tx.schedId}`);
    }
    if (tx.invoiceNo) parts.push(`INV:${tx.invoiceNo}`);
    if (parts.length > 0) return parts.join(' ');
    if (tx.orderTag) return tx.orderTag;
    const effType = tx.txType === 'REVERSAL' ? tx.reversalOfType : tx.txType;
    if (effType === 'TRANSFER' && tx.transferDir === 'FLOOR_TO_WH') return '無訂單備庫';
    return '';
  }

  function openReasonModal({ title, message, warningHtml = '', placeholder = '輸入原因', confirmText = '確定' }) {
    return new Promise(resolve => {
      const wrap = document.createElement('div');
      wrap.className = 'wms-modal-backdrop';
      wrap.innerHTML = `
        <div class="wms-modal">
          <h3>${E.escapeHtml(title)}</h3>
          <p class="muted" style="margin-bottom:10px;">${E.escapeHtml(message)}</p>
          ${warningHtml ? `<div class="warn-callout">${warningHtml}</div>` : ''}
          <textarea id="wms-modal-reason" class="input" rows="3" placeholder="${E.escapeHtml(placeholder)}"></textarea>
          <div class="wms-modal-actions">
            <button type="button" class="btn btn-outline" id="wms-modal-cancel">取消</button>
            <button type="button" class="btn btn-danger" id="wms-modal-ok">${E.escapeHtml(confirmText)}</button>
          </div>
        </div>`;
      document.body.appendChild(wrap);
      const input = wrap.querySelector('#wms-modal-reason');
      input.focus();
      const close = (val) => { wrap.remove(); resolve(val); };
      wrap.querySelector('#wms-modal-cancel').addEventListener('click', () => close(null));
      wrap.querySelector('#wms-modal-ok').addEventListener('click', () => {
        const val = input.value.trim();
        if (!val) { E.showToast('請填原因', 'error'); input.focus(); return; }
        close(val);
      });
    });
  }

  function buildItemOptionsHtml(typeFilter = null, selectedCode = '', stockMode = 'DUAL') {
    const items = Object.values(S.items || {})
      .filter(it => it && !it.archived && (!typeFilter || (Array.isArray(typeFilter) ? typeFilter.includes(it.type) : it.type === typeFilter)))
      .sort((a, b) => String(a.code).localeCompare(String(b.code)));

    return items.map(it => {
      const wh = E.roundQty((S.computed.whStock && S.computed.whStock[it.code]) || 0);
      const fl = E.roundQty((S.computed.stock && S.computed.stock[it.code]) || 0);
      const tot = E.roundQty(wh + fl);
      let badgeTxt = '';
      if (stockMode === 'WH') badgeTxt = `［庫房 ${wh}］`;
      else if (stockMode === 'FLOOR') badgeTxt = `［現場 ${fl}］`;
      else if (stockMode === 'DUAL') badgeTxt = `［庫${wh}/現${fl}］`;
      else if (stockMode === 'TOTAL') badgeTxt = `［全廠 ${tot}］`;
      else if (stockMode === 'TYPE') badgeTxt = `(${it.type || 'RAW'})`;

      const namePart = (it.name && it.name !== it.code) ? ` — ${it.name}` : '';
      const searchMeta = `${it.code} ${it.name || ''} ${it.drawingNo || ''} ${it.partNo || ''} ${it.type || ''}`;
      return `<option value="${E.escapeHtml(it.code)}" data-search="${E.escapeHtml(searchMeta)}" ${it.code === selectedCode ? 'selected' : ''}>${E.escapeHtml(it.code + namePart)}${badgeTxt}</option>`;
    }).join('');
  }

  function getBomSteps(bom) {
    if (!bom || !bom.steps) return [];
    const arr = Array.isArray(bom.steps) ? bom.steps : Object.values(bom.steps);
    return arr.filter(Boolean);
  }

  function getStepInputs(st) {
    if (!st || !st.inputs) return [];
    const arr = Array.isArray(st.inputs) ? st.inputs : Object.values(st.inputs);
    return arr.filter(Boolean);
  }

  function stripUndefinedDeep(val) {
    if (val === undefined) return null;
    if (val === null || typeof val !== 'object') return val;
    if (Array.isArray(val)) return val.map(v => stripUndefinedDeep(v));
    const out = {};
    Object.entries(val).forEach(([k, v]) => {
      if (v !== undefined) out[k] = stripUndefinedDeep(v);
    });
    return out;
  }

  async function commitMultiPath(updates) {
    if (!updates || Object.keys(updates).length === 0) return;
    const cleanUpdates = {};
    Object.entries(updates).forEach(([rawPath, val]) => {
      const path = String(rawPath || '').replace(/^\/+|\/+$/g, '');
      if (!path || path.includes('//')) {
        throw new Error(`無效資料路徑：${rawPath}`);
      }
      const badSeg = path.split('/').find(seg => /[.#$\[\]]/.test(seg));
      if (badSeg) {
        throw new Error(`路徑含非法字元「${badSeg}」（不可含 . # $ [ ]）`);
      }
      cleanUpdates[path] = (val === null) ? null : stripUndefinedDeep(val);
    });

    if (S.isDemoMode) {
      Object.entries(cleanUpdates).forEach(([path, val]) => {
        const parts = path.split('/').filter(Boolean);
        if (parts[0] === 'public_view') {
          const branch = parts[1];
          const mapObj = branch === 'items' ? S.items
            : (branch === 'boms' ? S.boms
            : (branch === 'schedules' ? S.schedules
            : (branch === 'transactions' ? S.transactions : null)));
          if (!mapObj) return;
          if (parts.length === 3) {
            if (val === null) delete mapObj[parts[2]];
            else mapObj[parts[2]] = val;
          } else if (parts.length === 4 && mapObj[parts[2]]) {
            if (val === null) delete mapObj[parts[2]][parts[3]];
            else mapObj[parts[2]][parts[3]] = val;
          }
        } else if (parts[0] === 'private_console') {
          if (parts[1] === 'whitelist' && parts[2]) {
            if (val === null) delete CState.whitelist[parts[2]];
            else CState.whitelist[parts[2]] = val;
          } else if (parts[1] === 'audit_logs' && parts[2]) {
            CState.auditLogs[parts[2]] = val;
            invalidateAuditIndex();
          }
        }
      });
      invalidateIndexes();
      if (typeof E.recomputeAndRender === 'function') E.recomputeAndRender();
      if (window.AppConsole && typeof window.AppConsole.onDataUpdated === 'function') window.AppConsole.onDataUpdated();
      return;
    }

    ensureFirebaseRefs();
    if (!S.db) throw new Error('資料庫未連線');
    try {
      await S.db.ref('/').update(cleanUpdates);
    } catch (err) {
      console.error('[WMS commitMultiPath failed]', err, Object.keys(cleanUpdates));
      throw err;
    }
  }

  function stripAdminText(raw) {
    let s = String(raw == null ? '' : raw);
    s = s
      .replace(/\s*[（(]\s*(?:展示)?管理員\s*[）)]\s*/g, '')
      .replace(/^(?:展示)?管理員$/g, '')
      .trim();
    return s;
  }

  function nextPreInvLot(dateStr) {
    const m = String(dateStr || '').match(/^(\d{4})/);
    const yy = m ? m[1].slice(2) : String(new Date().getFullYear()).slice(2);
    const rx = new RegExp(`^PRE\\.INV${yy}(\\d+)$`, 'i');
    let maxSeq = 0;
    const scanVal = (v) => {
      const s = String(v || '').trim();
      const hit = s.match(rx);
      if (hit) {
        const num = Number(hit[1]) || 0;
        if (num > maxSeq) maxSeq = num;
      }
    };
    // 掃描全部交易（含已作廢單據）與排程，避免實體標籤撞號
    Object.values(S.transactions || {}).forEach(tx => {
      if (!tx) return;
      scanVal(tx.lotNo);
      scanVal(tx.invoiceNo);
    });
    Object.values(S.schedules || {}).forEach(sc => {
      if (!sc) return;
      scanVal(sc.invoiceNo);
    });
    return `PRE.INV${yy}${String(maxSeq + 1).padStart(3, '0')}`;
  }

  function resolveLotDisplayInvoice(itemCode, lotNo) {
    const code = String(itemCode || '').trim();
    const lot = String(lotNo || '').trim();
    if (!lot || lot === '--' || lot === '待補進貨批號' || lot === '缺料' || lot === '無批號' || lot === '目前無批號') return '';
    if (/^PRE\.INV\d+/i.test(lot)) return lot;
    const cleanInv = (v) => {
      const s = String(v || '').trim();
      return (s && s.toUpperCase() !== 'TBD') ? s : '';
    };
    const foundInvs = [];
    const pushInv = (v) => {
      const c = cleanInv(v);
      if (c && !foundInvs.includes(c)) foundInvs.push(c);
    };

    ensureIndexes();
    const lotLow = lot.toLowerCase();
    const txs = code ? (Idx.txByItemLot.get(`${code}||${lotLow}`) || []) : [];
    for (let i = 0; i < txs.length; i++) {
      const tx = txs[i];
      if (tx.txType === 'WORKLOG' || tx.txType === 'OUTBOUND') {
        pushInv(tx.invoiceNo);
        if (tx.schedId && S.schedules && S.schedules[tx.schedId]) {
          pushInv(S.schedules[tx.schedId].invoiceNo);
        }
      }
    }

    // 反查所有有效出貨單（支援一對多拆批出貨以 / 並列）
    const allTxs = Object.values(S.transactions || {});
    for (let i = 0; i < allTxs.length; i++) {
      const tx = allTxs[i];
      if (!tx || tx.status !== 'ACTIVE' || tx.txType !== 'OUTBOUND') continue;
      if (code && tx.itemCode !== code) continue;
      if (String(tx.lotNo || '').trim().toLowerCase() !== lotLow) continue;
      pushInv(tx.invoiceNo);
      if (tx.schedId && S.schedules && S.schedules[tx.schedId]) {
        pushInv(S.schedules[tx.schedId].invoiceNo);
      }
    }
    return foundInvs.join(' / ');
  }

  function resolveStepName(itemCode, seq, txDateHint = '') {
    const seqNum = Number(seq);
    if (!Number.isFinite(seqNum)) return '';
    const code = String(itemCode || '').trim();
    const bomSteps = code && S.boms && S.boms[code] ? getBomSteps(S.boms[code]) : [];
    if (bomSteps.length > 0) {
      const hit = bomSteps.find(st => Number(st.seq) === seqNum);
      if (hit && (hit.stepName || hit.name)) return String(hit.stepName || hit.name).trim();
      if (seqNum >= 1 && seqNum <= bomSteps.length && (bomSteps[seqNum - 1].stepName || bomSteps[seqNum - 1].name)) {
        return String(bomSteps[seqNum - 1].stepName || bomSteps[seqNum - 1].name).trim();
      }
    }
    const allTxs = Object.values(S.transactions || {});
    for (let i = 0; i < allTxs.length; i++) {
      const tx = allTxs[i];
      if (!tx || tx.status !== 'ACTIVE' || tx.txType !== 'WORKLOG') continue;
      if (code && tx.itemCode !== code) continue;
      if (Number(tx.stepSeq) === seqNum && tx.stepName) {
        if (!txDateHint || tx.txDate === txDateHint) return String(tx.stepName).trim();
      }
    }
    return '';
  }

  let activeColPopoverEl = null;
  let activeColPopoverCleanup = null;

  function closeColFilterPopover() {
    if (activeColPopoverEl) {
      activeColPopoverEl.remove();
      activeColPopoverEl = null;
    }
    if (activeColPopoverCleanup) {
      document.removeEventListener('mousedown', activeColPopoverCleanup, true);
      activeColPopoverCleanup = null;
    }
  }

  function openColFilterPopover(anchorEl, title, currentVal, onApply) {
    closeColFilterPopover();
    if (!anchorEl) return;
    const pop = document.createElement('div');
    pop.className = 'wms-col-popover';
    pop.innerHTML = `
      <div class="wms-col-popover-head">
        <span>🔍 ${E.escapeHtml(title)}</span>
        <button type="button" class="btn btn-outline btn-sm" data-cp-close style="padding:1px 6px;">✕</button>
      </div>
      <div class="wms-col-popover-row">
        <input type="text" class="input" data-cp-input value="${E.escapeHtml(currentVal || '')}" placeholder="關鍵字" autocomplete="off" />
        <button type="button" class="btn btn-primary btn-sm" data-cp-ok>確定</button>
      </div>
      <div style="display:flex; justify-content:flex-end; margin-top:7px;">
        <button type="button" class="btn btn-outline btn-sm" data-cp-clear>清除</button>
      </div>`;
    document.body.appendChild(pop);

    const rect = anchorEl.getBoundingClientRect();
    const popW = 254;
    const left = Math.max(8, Math.min(window.innerWidth - popW - 8, rect.left));
    const top = Math.min(window.innerHeight - 135, rect.bottom + 6);
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;

    const inp = pop.querySelector('[data-cp-input]');
    inp.focus();
    inp.select();

    const applyAndClose = (val) => {
      closeColFilterPopover();
      if (typeof onApply === 'function') onApply(String(val || '').trim());
    };
    pop.querySelector('[data-cp-close]').addEventListener('click', closeColFilterPopover);
    pop.querySelector('[data-cp-ok]').addEventListener('click', () => applyAndClose(inp.value));
    pop.querySelector('[data-cp-clear]').addEventListener('click', () => applyAndClose(''));
    inp.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); applyAndClose(inp.value); }
      else if (e.key === 'Escape') { e.preventDefault(); closeColFilterPopover(); }
    });

    activeColPopoverEl = pop;
    activeColPopoverCleanup = (ev) => {
      if (!pop.contains(ev.target) && !anchorEl.contains(ev.target)) closeColFilterPopover();
    };
    setTimeout(() => {
      if (activeColPopoverCleanup) document.addEventListener('mousedown', activeColPopoverCleanup, true);
    }, 0);
  }

  function decorateFilterableHeaders(table, colDefs, filterMap, onFilterChange) {
    if (!table) return;
    const ths = Array.from(table.querySelectorAll('thead th'));
    colDefs.forEach(def => {
      const th = ths[def.idx];
      if (!th || th.style.display === 'none') return;
      if (!th.dataset.baseTitle) th.dataset.baseTitle = def.label || th.textContent.trim();
      const label = th.dataset.baseTitle;
      const curVal = String(filterMap[def.key] || '').trim();
      th.classList.add('th-filterable');
      th.classList.toggle('has-filter', Boolean(curVal));
      th.title = `篩選 ${label}`;
      th.innerHTML = `${E.escapeHtml(label)}<span class="th-filter-ico">🔍</span>${curVal ? `<span class="th-filter-tag">${E.escapeHtml(curVal)}</span>` : ''}`;
      th.onclick = (e) => {
        e.stopPropagation();
        openColFilterPopover(th, label, filterMap[def.key] || '', (nextVal) => {
          if (nextVal) filterMap[def.key] = nextVal;
          else delete filterMap[def.key];
          onFilterChange();
        });
      };
    });
  }

  function isSimTabEl(el) {
    if (!el) return false;
    const t = String((el.dataset && el.dataset.tab) || '').toLowerCase();
    const txt = String(el.textContent || '');
    return txt.includes('模擬試算') || t === 'sim' || t === 'simulation' || t === 'simulator';
  }

  function applyNavReorgUi() {
    // 1. 出貨評估 -> 出貨狀況
    document.querySelectorAll('.nav-tab[data-tab="readiness"], .mnav-btn[data-tab="readiness"]').forEach(btn => {
      if (btn.textContent.includes('出貨評估')) {
        btn.textContent = btn.textContent.replace('出貨評估', '出貨狀況');
      } else if (!btn.textContent.includes('出貨狀況')) {
        btn.textContent = '📊 出貨狀況';
      }
    });

    // 2. 徹底移除「模擬試算」分頁按鈕、對應面板與頁面內入口按鈕
    const simTabIds = new Set(['sim', 'simulation', 'simulator']);
    document.querySelectorAll('.nav-tab, .mnav-btn, button, a').forEach(el => {
      if (isSimTabEl(el)) {
        if (el.dataset && el.dataset.tab) simTabIds.add(el.dataset.tab);
        el.remove();
      }
    });
    simTabIds.forEach(tid => {
      const p = document.getElementById(`panel-${tid}`);
      if (p) p.remove();
    });
    document.querySelectorAll('.tab-panel').forEach(sec => {
      const h = sec.querySelector('h2, h3');
      if (h && h.textContent && h.textContent.includes('模擬試算')) sec.remove();
    });

    // 3. 隱藏獨立出貨月曆分頁與舊版最上方上一頁橫條
    document.querySelectorAll('.nav-tab[data-tab="calendar"], .mnav-btn[data-tab="calendar"]').forEach(el => {
      el.style.display = 'none';
    });
    const legacyBackBar = document.getElementById('wms-back-bar');
    if (legacyBackBar) legacyBackBar.remove();
  }

  function hasRelJump() {
    return Array.isArray(CState.relHistory) && CState.relHistory.length > 0;
  }

  function peekRelJump() {
    return hasRelJump() ? CState.relHistory[CState.relHistory.length - 1] : null;
  }

  function pushRelJump(entry) {
    if (!entry || CState.isGoingBack) return;
    CState.relHistory.push({ ...entry });
    if (CState.relHistory.length > 20) CState.relHistory.shift();
    updateTraceBackBtn();
  }

  function popRelJump() {
    if (!hasRelJump()) return null;
    const item = CState.relHistory.pop();
    updateTraceBackBtn();
    return item;
  }

  function clearRelHistory() {
    CState.relHistory = [];
    updateTraceBackBtn();
  }

  function updateTraceBackBtn() {
    const panel = document.getElementById('panel-trace');
    const existing = document.getElementById('btn-trace-rel-back');
    const top = peekRelJump();
    const shouldShow = Boolean(panel && top && (top.type === 'ORDER_MODAL' || top.type === 'TRACE_LOT'));
    if (!shouldShow) {
      if (existing) existing.remove();
      return;
    }
    if (existing) return;

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'btn-trace-rel-back';
    btn.className = 'wms-rel-back-btn';
    btn.textContent = '⬅️ 上一頁';
    btn.title = '回到剛才查看的訂單詳情';
    btn.addEventListener('click', () => execRelBack());

    const runBtn = document.getElementById('btn-run-trace');
    if (runBtn && runBtn.parentNode) {
      runBtn.parentNode.insertBefore(btn, runBtn.nextSibling);
    } else {
      const head = panel.querySelector('.panel-header');
      if (head) head.appendChild(btn);
      else panel.insertBefore(btn, panel.firstChild);
    }
  }

  function execRelBack(closeModalFn = null) {
    const entry = popRelJump();
    if (!entry) {
      if (typeof closeModalFn === 'function') closeModalFn();
      return;
    }
    CState.isGoingBack = true;
    try {
      if (typeof closeModalFn === 'function') closeModalFn();
      if (entry.type === 'ORDER_MODAL') {
        if (entry.tab === 'readiness' && entry.readinessSubView) {
          CState.readinessSubView = entry.readinessSubView;
        }
        switchTabSafe(entry.tab || 'readiness', { skipClearRel: true });
        if (entry.tab === 'readiness' && window._WmsInternal && window._WmsInternal.renderUnifiedReadinessPanel) {
          setTimeout(() => window._WmsInternal.renderUnifiedReadinessPanel(), 15);
        }
        setTimeout(() => {
          CState.isGoingBack = false;
          updateTraceBackBtn();
          if (entry.schedId && window._WmsInternal && window._WmsInternal.openOrderDetailModal) {
            window._WmsInternal.openOrderDetailModal(entry.schedId, entry.expandKey || '');
          }
        }, 45);
        return;
      }
      if (entry.type === 'TRACE' || entry.type === 'TRACE_LOT') {
        switchTabSafe('trace', { skipClearRel: true });
        const inp = document.getElementById('trace-lot-input');
        const runBtn = document.getElementById('btn-run-trace');
        if (inp && entry.lotKw && inp.value.trim() !== entry.lotKw) {
          inp.value = entry.lotKw;
          if (runBtn) runBtn.click();
        }
      }
    } finally {
      setTimeout(() => {
        CState.isGoingBack = false;
        updateTraceBackBtn();
      }, 60);
    }
  }

  function switchTabSafe(tabName, opts = null) {
    const skipClearRel = Boolean(opts && (opts.skipClearRel || opts.skipHistory));
    let targetTab = tabName;
    if (targetTab === 'calendar') {
      targetTab = 'readiness';
      CState.readinessSubView = 'CALENDAR';
    } else if (/^(sim|simulation|simulator)$/i.test(String(targetTab || ''))) {
      targetTab = 'readiness';
    }
    if (!skipClearRel && !CState.isGoingBack) {
      clearRelHistory();
    }
    if (typeof E.switchTab === 'function') {
      E.switchTab(targetTab);
    } else {
      const btn = document.querySelector(`.nav-tab[data-tab="${targetTab}"]`);
      if (btn) btn.click();
    }
    scrollActiveNavIntoView(targetTab);
    updateTraceBackBtn();
    if (targetTab === 'readiness' && window._WmsInternal && window._WmsInternal.renderUnifiedReadinessPanel) {
      setTimeout(() => window._WmsInternal.renderUnifiedReadinessPanel(), 15);
    }
  }

  function scrollActiveNavIntoView(tabName = null) {
    const nav = document.getElementById('main-nav');
    if (!nav) return;
    const target = tabName
      ? nav.querySelector(`.nav-tab[data-tab="${tabName}"]`)
      : nav.querySelector('.nav-tab.active');
    if (target && typeof target.scrollIntoView === 'function') {
      try {
        target.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
      } catch {
        target.scrollIntoView();
      }
    }
  }

  function bindNavScrollAutoCenter() {
    const nav = document.getElementById('main-nav');
    if (!nav || nav.dataset.scrollBound === '1') return;
    nav.dataset.scrollBound = '1';
    nav.addEventListener('click', e => {
      const btn = e.target.closest('.nav-tab');
      if (btn) setTimeout(() => scrollActiveNavIntoView(btn.dataset.tab), 30);
    });
    nav.addEventListener('wheel', e => {
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && nav.scrollWidth > nav.clientWidth) {
        e.preventDefault();
        nav.scrollLeft += e.deltaY;
      }
    }, { passive: false });
  }

  function renderSyncHealthBadges() {
    const box = document.getElementById('sync-health-badges');
    if (!box) return;
    const meta = CState.systemMeta || {};
    const nowMs = Date.now();

    const buildBadge = (label, info) => {
      if (!info || !info.lastRunAt) {
        return `<span class="sync-pill" title="尚未同步">${label} 待同步</span>`;
      }
      const ageHrs = (nowMs - Number(info.lastRunAt)) / 3600000;
      const isStale = ageHrs > SYNC_STALE_HOURS;
      const hasWarn = String(info.status || '').toUpperCase() === 'WARN' || (Array.isArray(info.failedFiles) && info.failedFiles.length > 0);
      const shortTime = String(info.lastRunStr || '').slice(5) || '--';

      let cls = 'ok', ico = '✅', tipExtra = '';
      if (hasWarn) {
        cls = 'err'; ico = '⚠️';
        tipExtra = `（未讀取：${(info.failedFiles || []).join(', ')}）`;
      } else if (isStale) {
        cls = 'warn'; ico = '🟠';
        tipExtra = `（逾 ${Math.floor(ageHrs)}h 未更新）`;
      }
      const title = `${label}最後同步：${info.lastRunStr || '--'}${tipExtra}`;
      return `<span class="sync-pill ${cls}" title="${E.escapeHtml(title)}">${label} ${E.escapeHtml(shortTime)} ${ico}</span>`;
    };

    box.innerHTML = buildBadge('庫房', meta.wh_sync) + buildBadge('OPOR', meta.opor_sync);
  }

  /* ==================== 5. 索引加速版跨單 FIFO 扣帳引擎 ==================== */
  function getInboundLotsFifoForMaterial(matCode) {
    ensureIndexes();
    const combined = {};
    const whArr = Idx.whLotsByItem.get(matCode) || [];
    const flArr = Idx.flLotsByItem.get(matCode) || [];
    for (let i = 0; i < whArr.length; i++) combined[whArr[i].lotNo] = E.roundQty((combined[whArr[i].lotNo] || 0) + whArr[i].qty);
    for (let i = 0; i < flArr.length; i++) combined[flArr[i].lotNo] = E.roundQty((combined[flArr[i].lotNo] || 0) + flArr[i].qty);

    let totalNeg = 0;
    const list = [];
    const lotKeys = Object.keys(combined);
    for (let i = 0; i < lotKeys.length; i++) {
      const lotNo = lotKeys[i];
      const q = combined[lotNo];
      if (q > 0.0001) {
        const earliest = Idx.lotEarliestInDate.get(`${matCode}||${lotNo}`);
        const isInit = (lotNo === 'INIT' || lotNo === 'WH-INIT' || lotNo === 'WH-前期餘額');
        list.push({
          lotNo,
          inDate: earliest || (isInit ? '期初庫存' : '既有批號'),
          sortDate: earliest || (isInit ? '0000-00-00' : '9999-99-99'),
          qty: q
        });
      } else if (q < -0.0001) {
        totalNeg = E.roundQty(totalNeg + Math.abs(q));
      }
    }

    list.sort((a, b) => a.sortDate.localeCompare(b.sortDate) || a.lotNo.localeCompare(b.lotNo));

    if (totalNeg > 0.0001) {
      let remNeg = totalNeg;
      for (const l of list) {
        if (remNeg <= 0.0001) break;
        const cut = E.roundQty(Math.min(l.qty, remNeg));
        l.qty = E.roundQty(l.qty - cut);
        remNeg = E.roundQty(remNeg - cut);
      }
    }

    let cleanList = list.filter(l => l.qty > 0.0001);

    const hasWh = Boolean(S.computed.whStock && Object.prototype.hasOwnProperty.call(S.computed.whStock, matCode));
    const hasFl = Boolean(S.computed.stock && Object.prototype.hasOwnProperty.call(S.computed.stock, matCode));
    if (hasWh || hasFl) {
      const realTotal = E.roundQty(Math.max(0,
        (hasWh ? (Number(S.computed.whStock[matCode]) || 0) : 0) +
        (hasFl ? (Number(S.computed.stock[matCode]) || 0) : 0)
      ));
      const poolTotal = E.roundQty(cleanList.reduce((acc, l) => acc + l.qty, 0));

      if (realTotal < poolTotal - 0.0001) {
        let excess = E.roundQty(poolTotal - realTotal);
        for (const l of cleanList) {
          if (excess <= 0.0001) break;
          const cut = E.roundQty(Math.min(l.qty, excess));
          l.qty = E.roundQty(l.qty - cut);
          excess = E.roundQty(excess - cut);
        }
        cleanList = cleanList.filter(l => l.qty > 0.0001);
      } else if (realTotal > poolTotal + 0.0001) {
        cleanList.push({
          lotNo: '即時庫存補齊',
          inDate: '即時同步',
          sortDate: '9999-99-99',
          qty: E.roundQty(realTotal - poolTotal)
        });
      }
    }

    return cleanList;
  }

  function buildVirtualLotPool() {
    ensureIndexes();
    const pool = {};
    const codes = new Set(Object.keys(S.items || {}));
    Idx.whLotsByItem.forEach((_, c) => codes.add(c));
    Idx.flLotsByItem.forEach((_, c) => codes.add(c));
    Object.keys(S.computed.whStock || {}).forEach(c => { if (c) codes.add(c); });
    Object.keys(S.computed.stock || {}).forEach(c => { if (c) codes.add(c); });
    codes.forEach(c => {
      pool[c] = getInboundLotsFifoForMaterial(c);
    });
    return pool;
  }

  function consumeFromVirtualPool(pool, itemCode, needQty, roleTag, outRows, allowShortage = true) {
    let remain = E.roundQty(Math.max(0, needQty));
    let takenTotal = 0;
    const lots = pool[itemCode] || [];
    for (const l of lots) {
      if (remain <= 0.0001) break;
      if (l.qty <= 0.0001) continue;
      const take = E.roundQty(Math.min(l.qty, remain));
      l.qty = E.roundQty(l.qty - take);
      remain = E.roundQty(remain - take);
      takenTotal = E.roundQty(takenTotal + take);
      outRows.push({ itemCode, lotNo: l.lotNo, inDate: l.inDate, qty: take, role: roleTag });
    }
    if (allowShortage && remain > 0.0001) {
      outRows.push({ itemCode, lotNo: '缺料', inDate: '--', qty: remain, role: 'SHORTAGE' });
    }
    return { taken: takenTotal, remain };
  }

  function deductManualFromVirtualPool(pool, itemCode, lotNo, qty) {
    const lots = pool[itemCode];
    if (!lots || qty <= 0) return;
    let rem = E.roundQty(qty);
    const exact = lots.find(l => l.lotNo === lotNo && l.qty > 0.0001);
    if (exact) {
      const take = E.roundQty(Math.min(exact.qty, rem));
      exact.qty = E.roundQty(exact.qty - take);
      rem = E.roundQty(rem - take);
    }
    if (rem > 0.0001) {
      for (const l of lots) {
        if (rem <= 0.0001) break;
        if (l.qty <= 0.0001) continue;
        const take = E.roundQty(Math.min(l.qty, rem));
        l.qty = E.roundQty(l.qty - take);
        rem = E.roundQty(rem - take);
      }
    }
  }

  function mergeBreakdownRows(rows) {
    const merged = [];
    const idxMap = {};
    rows.forEach(r => {
      if (!r || !r.itemCode || Number(r.qty) <= 0.0001) return;
      const k = `${r.itemCode}||${r.lotNo}||${r.role || ''}`;
      if (idxMap[k] !== undefined) {
        merged[idxMap[k]].qty = E.roundQty(merged[idxMap[k]].qty + Number(r.qty));
      } else {
        idxMap[k] = merged.length;
        const copy = { itemCode: r.itemCode, lotNo: r.lotNo, inDate: r.inDate || '--', qty: E.roundQty(Number(r.qty)), role: r.role || 'RAW' };
        if (Array.isArray(r.components) && r.components.length) copy.components = r.components;
        if (r.sourceNote) copy.sourceNote = r.sourceNote;
        merged.push(copy);
      }
    });
    return merged;
  }

  function reconstructClosedScheduleMaterials(sc) {
    ensureIndexes();
    const rows = [];
    const direct = Idx.outboundBySched.get(sc.schedId) || [];
    const byInv = (sc.invoiceNo && sc.itemCode)
      ? (Idx.outboundNoSchedByInvItem.get(`${String(sc.invoiceNo).toLowerCase()}||${sc.itemCode}`) || [])
      : [];
    const linkedOut = byInv.length ? [...direct, ...byInv] : direct;

    for (let i = 0; i < linkedOut.length; i++) {
      const tx = linkedOut[i];
      rows.push({ itemCode: tx.itemCode, lotNo: tx.lotNo || '歷史出貨', inDate: tx.txDate || '--', qty: E.roundQty(Number(tx.goodQty) || 0), role: 'FG_STOCK' });
      const wkArr = Idx.worklogsByItemLot.get(`${tx.itemCode}||${String(tx.lotNo || '').trim().toLowerCase()}`) || [];
      for (let j = 0; j < wkArr.length; j++) {
        const wk = wkArr[j];
        (wk.consumedLots || []).forEach(c => {
          rows.push({ itemCode: c.itemCode, lotNo: c.lotNo || '--', inDate: wk.txDate || '--', qty: E.roundQty(Number(c.qty) || 0), role: 'RAW' });
        });
      }
    }
    return mergeBreakdownRows(rows);
  }

  function computeGlobalOrderMaterialAllocations() {
    ensureIndexes();
    if (Idx.allocNormal) return Idx.allocNormal;

    const pool = buildVirtualLotPool();
    const resultMap = {};
    const allScheds = Object.values(S.schedules || {}).filter(Boolean);

    const openList = [];
    allScheds.forEach(sc => {
      const qty = E.roundQty(Number(sc.qty) || 0);
      const shipped = E.roundQty(Number(sc.shippedQty) || 0);
      const rem = E.roundQty(Math.max(0, qty - shipped));
      const isIssue = Boolean(sc.issueFlag || sc.status === 'ISSUE');
      const isClosed = !isIssue && (sc.status === 'CLOSED' || sc.status === 'AUTO_CLOSED' || rem <= 0.0001);

      if (isClosed) {
        if (Array.isArray(sc.materialBreakdown) && sc.materialBreakdown.length > 0) {
          resultMap[sc.schedId] = { rows: sc.materialBreakdown, fgUsed: Number(sc.fgUsedSnapshot) || 0, needProduce: Number(sc.needProduceSnapshot) || 0, isSnapshot: true };
        } else {
          const histRows = reconstructClosedScheduleMaterials(sc);
          resultMap[sc.schedId] = { rows: histRows, fgUsed: 0, needProduce: 0, isSnapshot: false, isClosedNoSnap: histRows.length === 0 };
        }
      } else {
        openList.push({ sc, rem });
      }
    });

    openList.sort((a, b) => {
      const da = /^\d{4}-\d{2}-\d{2}$/.test(a.sc.dueDate || '') ? a.sc.dueDate : '9999-99-99';
      const db = /^\d{4}-\d{2}-\d{2}$/.test(b.sc.dueDate || '') ? b.sc.dueDate : '9999-99-99';
      if (da !== db) return da.localeCompare(db);
      const pa = Number(a.sc.priority) || 50;
      const pb = Number(b.sc.priority) || 50;
      if (pa !== pb) return pa - pb;
      return String(a.sc.schedId || '').localeCompare(String(b.sc.schedId || ''));
    });

    openList.forEach(({ sc, rem }) => {
      if (sc.manualOverride && Array.isArray(sc.materialBreakdown)) {
        sc.materialBreakdown.forEach(r => deductManualFromVirtualPool(pool, r.itemCode, r.lotNo, Number(r.qty) || 0));
        resultMap[sc.schedId] = { rows: sc.materialBreakdown, fgUsed: 0, needProduce: rem, isManual: true };
      }
    });

    const allocateRecursive = (itemCode, needQty, isRoot, depth, rowsOut, visiting) => {
      if (!itemCode || needQty <= 0.0001 || depth > 8 || visiting.has(itemCode)) return { stockUsed: 0, produced: 0 };
      const bom = S.boms && S.boms[itemCode];
      const bomSteps = getBomSteps(bom);
      const hasBom = bomSteps.length > 0;

      if (!hasBom) {
        const res = consumeFromVirtualPool(pool, itemCode, needQty, isRoot ? 'FG_STOCK' : 'RAW', rowsOut, true);
        return { stockUsed: res.taken, produced: 0 };
      }

      const stockRes = consumeFromVirtualPool(pool, itemCode, needQty, isRoot ? 'FG_STOCK' : 'SEMI_STOCK', rowsOut, false);
      const toProduce = stockRes.remain;
      if (toProduce > 0.0001) {
        const nextVisit = new Set(visiting);
        nextVisit.add(itemCode);
        const steps = bomSteps.slice().sort((a, b) => (a.seq || 0) - (b.seq || 0));
        steps.forEach(st => {
          getStepInputs(st).forEach(inp => {
            const u = Number(inp.qtyPerUnit) || 0;
            if (inp.itemCode && u > 0) {
              allocateRecursive(inp.itemCode, E.roundQty(toProduce * u), false, depth + 1, rowsOut, nextVisit);
            }
          });
        });
      }
      return { stockUsed: stockRes.taken, produced: toProduce };
    };

    openList.forEach(({ sc, rem }) => {
      if (resultMap[sc.schedId]) return;
      const rows = [];
      const res = allocateRecursive(sc.itemCode, rem, true, 0, rows, new Set());
      resultMap[sc.schedId] = {
        rows: mergeBreakdownRows(rows),
        fgUsed: res.stockUsed,
        needProduce: res.produced,
        isManual: false
      };
    });

    Idx.allocNormal = resultMap;
    return resultMap;
  }

  function computeOrderMaterialFifo(sc, precomputedMap = null) {
    if (!sc) return [];
    const map = precomputedMap || computeGlobalOrderMaterialAllocations(false);
    const pack = map[sc.schedId];
    return pack && Array.isArray(pack.rows) ? pack.rows : [];
  }

  function getOrderMaterialPack(sc, precomputedMap = null) {
    if (!sc) return { rows: [], fgUsed: 0, needProduce: 0 };
    const map = precomputedMap || computeGlobalOrderMaterialAllocations(false);
    return map[sc.schedId] || { rows: [], fgUsed: 0, needProduce: 0 };
  }

  /* ==================== 6. 即時庫存相似搜尋與連動 CSV 匯出（安全防迴圈） ==================== */
  let isMutatingInvTable = false;

  function cleanupInventoryTableLayout() {
    const panel = document.getElementById('panel-inventory');
    if (!panel) return { modelColIdx: 0, nameColIdx: 1, specColIdx: 2, wipColIdx: -1, totalColIdx: -1, statusColIdx: -1, visibleCols: 8, colDefs: [] };

    // 隱藏「有 WIP」篩選按鈕與舊版全域搜尋框
    panel.querySelectorAll('.chip, button').forEach(btn => {
      if (btn.textContent && /WIP/i.test(btn.textContent)) btn.style.display = 'none';
    });
    ['inv-smart-search', 'inv-search'].forEach(id => {
      const el = document.getElementById(id);
      if (el) { el.value = ''; el.style.display = 'none'; }
    });

    const table = panel.querySelector('table');
    if (!table) return { modelColIdx: 0, nameColIdx: 1, specColIdx: 2, wipColIdx: -1, totalColIdx: -1, statusColIdx: -1, visibleCols: 8, colDefs: [] };

    // V16: 欄位結構為「型號」「品名」「料號 / 圖號」各自獨立
    const headRow = table.querySelector('thead tr');
    if (headRow) {
      const th0 = headRow.querySelector('th');
      if (th0 && !headRow.querySelector('th[data-wms-col="name"]')) {
        th0.dataset.wmsCol = 'model';
        th0.dataset.baseTitle = '型號';
        const nameTh = document.createElement('th');
        nameTh.dataset.wmsCol = 'name';
        nameTh.dataset.baseTitle = '品名';
        nameTh.textContent = '品名';
        headRow.insertBefore(nameTh, th0.nextSibling);
      }
      const nameThEl = headRow.querySelector('th[data-wms-col="name"]');
      if (nameThEl && !headRow.querySelector('th[data-wms-col="spec"]')) {
        const specTh = document.createElement('th');
        specTh.dataset.wmsCol = 'spec';
        specTh.dataset.baseTitle = '料號 / 圖號';
        specTh.textContent = '料號 / 圖號';
        headRow.insertBefore(specTh, nameThEl.nextSibling);
      }
    }

    let modelColIdx = 0, nameColIdx = 1, specColIdx = 2, wipColIdx = -1, totalColIdx = -1, statusColIdx = -1, visibleCols = 0;
    const colDefs = [];
    const ths = Array.from(table.querySelectorAll('thead th'));
    ths.forEach((th, idx) => {
      const rawTxt = (th.dataset.baseTitle || th.textContent || '').trim();
      if (/WIP/i.test(rawTxt)) {
        wipColIdx = idx;
        th.style.display = 'none';
        if (CState.invColFilters) delete CState.invColFilters[String(idx)];
      } else if (/狀態|燈號/.test(rawTxt)) {
        // V12: 刪除（隱藏）狀態燈號欄
        statusColIdx = idx;
        th.style.display = 'none';
        if (CState.invColFilters) delete CState.invColFilters[String(idx)];
      } else {
        visibleCols++;
        let cleanTitle = rawTxt;
        if (th.dataset.wmsCol === 'model') {
          modelColIdx = idx;
          cleanTitle = '型號';
        } else if (th.dataset.wmsCol === 'name') {
          nameColIdx = idx;
          cleanTitle = '品名';
        } else if (th.dataset.wmsCol === 'spec') {
          specColIdx = idx;
          cleanTitle = '料號 / 圖號';
        } else if (rawTxt.includes('庫房帳')) {
          cleanTitle = rawTxt.replace('庫房帳', '庫房');
        } else if (rawTxt.includes('現場帳')) {
          cleanTitle = rawTxt.replace('現場帳', '現場');
        } else if (rawTxt.includes('全廠')) {
          totalColIdx = idx;
          if (rawTxt.includes('安全')) cleanTitle = '📊 全廠';
        }
        th.dataset.baseTitle = cleanTitle;
        if (!/操作/.test(cleanTitle)) {
          colDefs.push({ idx, key: String(idx), label: cleanTitle });
        }
      }
    });
    return { modelColIdx, nameColIdx, specColIdx, wipColIdx, totalColIdx, statusColIdx, visibleCols: visibleCols || 8, colDefs };
  }

  function renderInvFilterSummaryBar() {
    const panel = document.getElementById('panel-inventory');
    if (!panel) return;
    const tableWrap = panel.querySelector('.table-wrap') || panel.querySelector('table');
    if (!tableWrap || !tableWrap.parentNode) return;
    let bar = document.getElementById('inv-col-filter-bar');
    if (!bar) {
      bar = document.createElement('div');
      bar.id = 'inv-col-filter-bar';
      bar.className = 'col-filter-active-bar hidden';
      tableWrap.parentNode.insertBefore(bar, tableWrap);
    }
    const table = panel.querySelector('table');
    const ths = table ? Array.from(table.querySelectorAll('thead th')) : [];
    const entries = Object.entries(CState.invColFilters || {}).filter(([, v]) => String(v || '').trim());
    if (entries.length === 0) {
      bar.classList.add('hidden');
      bar.innerHTML = '';
      return;
    }
    bar.classList.remove('hidden');
    bar.innerHTML = entries.map(([k, v]) => {
      const th = ths[Number(k)];
      const title = (th && (th.dataset.baseTitle || th.textContent)) || `欄${Number(k) + 1}`;
      return `<span class="col-filter-chip">${E.escapeHtml(title)}：${E.escapeHtml(v)} <button type="button" data-inv-clr="${E.escapeHtml(k)}">✕</button></span>`;
    }).join('') + `<button type="button" class="btn btn-outline btn-sm" id="btn-inv-clr-all">清除</button>`;

    bar.querySelectorAll('[data-inv-clr]').forEach(btn => {
      btn.addEventListener('click', () => {
        delete CState.invColFilters[btn.dataset.invClr];
        enhanceAndFilterInventoryTable();
      });
    });
    const allBtn = bar.querySelector('#btn-inv-clr-all');
    if (allBtn) {
      allBtn.addEventListener('click', () => {
        CState.invColFilters = {};
        enhanceAndFilterInventoryTable();
      });
    }
  }

  function buildInvSpecCellHtml(it) {
    if (!it || (!it.partNo && !it.drawingNo)) return '<span class="muted">--</span>';
    const parts = [];
    if (it.partNo) parts.push(`<span class="spec-pill">料:${E.escapeHtml(it.partNo)}</span>`);
    if (it.drawingNo) parts.push(`<span class="spec-pill">圖:${E.escapeHtml(it.drawingNo)}</span>`);
    return `<div class="spec-sub">${parts.join('')}</div>`;
  }

  function matchModelColumn(code, query) {
    const tokens = String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return true;
    const rawCode = String(code || '').toLowerCase();
    const fuzzyCode = normalizeFuzzy(code);
    return tokens.every(t => {
      const ft = normalizeFuzzy(t);
      return rawCode.includes(t) || (ft && fuzzyCode.includes(ft));
    });
  }

  function enhanceAndFilterInventoryTable() {
    const tbody = document.getElementById('inv-tbody');
    if (!tbody || isMutatingInvTable) return;
    isMutatingInvTable = true;
    if (CState.invObserver) CState.invObserver.disconnect();
    try {
      if (!CState.invColFilters) CState.invColFilters = {};
      const { modelColIdx, nameColIdx, specColIdx, wipColIdx, totalColIdx, statusColIdx, visibleCols, colDefs } = cleanupInventoryTableLayout();
      const panel = document.getElementById('panel-inventory');
      const table = panel ? panel.querySelector('table') : null;
      if (table) {
        decorateFilterableHeaders(table, colDefs, CState.invColFilters, () => enhanceAndFilterInventoryTable());
      }
      renderInvFilterSummaryBar();

      tbody.querySelectorAll('tr.smart-empty-row').forEach(el => el.remove());

      const activeFilters = Object.entries(CState.invColFilters).filter(([, v]) => String(v || '').trim());
      const rows = Array.from(tbody.querySelectorAll('tr'));
      const dataEntries = [];
      let visibleCount = 0;

      for (let i = 0; i < rows.length; i++) {
        const tr = rows[i];
        const td0 = tr.querySelector('td');
        if (!td0 || td0.classList.contains('empty-state') || td0.colSpan > 1) {
          if (td0 && td0.colSpan > 1) td0.colSpan = visibleCols;
          continue;
        }

        const strongEl = td0.querySelector('strong');
        const code = tr.dataset.code || (strongEl ? strongEl.textContent.trim() : '');
        if (code) tr.dataset.code = code;
        const it = code ? (S.items && S.items[code]) : null;

        // V16: 「型號」只保留型號；「品名」與「料號 / 圖號」各自獨立成欄
        let nameTd = tr.querySelector('td.wms-inv-name-td');
        if (!nameTd) {
          let fallbackName = '';
          const mutedEl = td0.querySelector('.muted, small, div:not(.spec-sub)');
          if (mutedEl) fallbackName = (mutedEl.textContent || '').trim();
          const nameText = (it && it.name) ? String(it.name).trim() : fallbackName;

          td0.innerHTML = `<strong>${E.escapeHtml(code)}</strong>`;

          nameTd = document.createElement('td');
          nameTd.className = 'wms-inv-name-td';
          nameTd.textContent = nameText || '--';
          tr.insertBefore(nameTd, td0.nextSibling);
        } else {
          // 清除型號欄內殘留的料號/圖號
          td0.querySelectorAll('.spec-sub').forEach(el => el.remove());
        }

        let specTd = tr.querySelector('td.wms-inv-spec-td');
        if (!specTd) {
          specTd = document.createElement('td');
          specTd.className = 'wms-inv-spec-td';
          specTd.innerHTML = buildInvSpecCellHtml(it);
          tr.insertBefore(specTd, nameTd.nextSibling);
        } else {
          const nextSpecHtml = buildInvSpecCellHtml(it);
          if (specTd.innerHTML !== nextSpecHtml) specTd.innerHTML = nextSpecHtml;
        }

        const tds = tr.children;
        if (wipColIdx >= 0 && tds[wipColIdx]) tds[wipColIdx].style.display = 'none';
        if (statusColIdx >= 0 && tds[statusColIdx]) tds[statusColIdx].style.display = 'none';

        if (totalColIdx >= 0 && tds[totalColIdx]) {
          const wh = E.roundQty((S.computed.whStock && S.computed.whStock[code]) || 0);
          const fl = E.roundQty((S.computed.stock && S.computed.stock[code]) || 0);
          const tot = E.roundQty(wh + fl);
          if (tds[totalColIdx].textContent.includes('/')) {
            tds[totalColIdx].innerHTML = `<strong>${tot}</strong>`;
          }
        }

        let matched = true;
        for (let fi = 0; fi < activeFilters.length; fi++) {
          const [colKey, kwRaw] = activeFilters[fi];
          const cIdx = Number(colKey);
          const cell = tds[cIdx];
          if (cIdx === modelColIdx) {
            if (!matchModelColumn(code, kwRaw)) { matched = false; break; }
          } else if (cIdx === nameColIdx) {
            const nameHay = [cell ? (cell.textContent || '') : '', (it && it.name) || '', (it && it.note) || ''].join(' ');
            if (!matchMultiKeywords(nameHay, kwRaw)) { matched = false; break; }
          } else if (cIdx === specColIdx) {
            const specHay = [cell ? (cell.textContent || '') : '', (it && it.partNo) || '', (it && it.drawingNo) || ''].join(' ');
            if (!matchMultiKeywords(specHay, kwRaw)) { matched = false; break; }
          } else {
            const hay = cell ? (cell.textContent || '') : '';
            if (!matchMultiKeywords(hay, kwRaw)) { matched = false; break; }
          }
        }

        tr.style.display = matched ? '' : 'none';
        if (matched) visibleCount++;
        const modelKw = CState.invColFilters[String(modelColIdx)] || '';
        const nameKw = CState.invColFilters[String(nameColIdx)] || '';
        const specKw = CState.invColFilters[String(specColIdx)] || '';
        const rank = matched
          ? (modelKw ? scorePrimaryMatch(code, modelKw)
              : (nameKw ? scorePrimaryMatch((it && it.name) || '', nameKw)
                  : (specKw ? scorePrimaryMatch(`${(it && it.partNo) || ''} ${(it && it.drawingNo) || ''}`, specKw) : 0)))
          : 99;
        dataEntries.push({ tr, code, rank });
      }

      if (dataEntries.length > 1) {
        dataEntries.sort((a, b) => a.rank - b.rank || String(a.code).localeCompare(String(b.code)));
        const frag = document.createDocumentFragment();
        for (let i = 0; i < dataEntries.length; i++) frag.appendChild(dataEntries[i].tr);
        tbody.appendChild(frag);
      }

      if (activeFilters.length > 0 && rows.length > 0 && visibleCount === 0) {
        const trEmpty = document.createElement('tr');
        trEmpty.className = 'smart-empty-row';
        trEmpty.innerHTML = `<td colspan="${visibleCols}" class="empty-state">查無資料</td>`;
        tbody.appendChild(trEmpty);
      }
    } finally {
      isMutatingInvTable = false;
      if (CState.invObserver && tbody) CState.invObserver.observe(tbody, { childList: true });
    }
  }

  function exportFilteredInventoryCsv() {
    const tbody = document.getElementById('inv-tbody');
    if (!tbody) return;
    const rows = Array.from(tbody.querySelectorAll('tr')).filter(tr => {
      if (tr.classList.contains('smart-empty-row')) return false;
      if (tr.style.display === 'none') return false;
      const td0 = tr.querySelector('td');
      return td0 && !td0.classList.contains('empty-state') && td0.colSpan <= 1;
    });

    if (rows.length === 0) return E.showToast('無資料可匯出', 'error');

    const esc = v => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`;
    const headers = ['型號', '品名', '圖號', '料號', '類別', '庫房', '現場', '全廠', '安全量', '批號'];
    const lines = [headers.map(esc).join(',')];

    rows.forEach(tr => {
      const td0 = tr.querySelector('td');
      const strongEl = td0 && td0.querySelector('strong');
      const code = tr.dataset.code || (strongEl ? strongEl.textContent.trim() : '');
      const it = (code && S.items && S.items[code]) || {};
      const wh = E.roundQty((S.computed.whStock && S.computed.whStock[code]) || 0);
      const fl = E.roundQty((S.computed.stock && S.computed.stock[code]) || 0);
      const tot = E.roundQty(wh + fl);

      const whLots = getAvailableLotsForItem(code, 'WH').map(l => `庫房:${l.lotNo}(${l.qty})`);
      const flLots = getAvailableLotsForItem(code, 'FLOOR').map(l => `現場:${l.lotNo}(${l.qty})`);
      const lotsTxt = [...whLots, ...flLots].join(' | ');

      lines.push([
        code, it.name || code, it.drawingNo || '', it.partNo || '',
        it.type || '', wh, fl, tot, Number(it.safetyStock) || 0, lotsTxt
      ].map(esc).join(','));
    });

    const blob = new Blob(['\uFEFF' + lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `即時庫存總表_${localTodayStr(0)}.csv`;
    a.click();
    E.showToast(`已匯出 ${rows.length} 筆`, 'success');
  }

  function initSmartInventorySearch() {
    const smartInp = document.getElementById('inv-smart-search');
    const rawInp = document.getElementById('inv-search');
    if (rawInp) rawInp.value = '';

    CState.invSmartSearch = '';
    if (smartInp) { smartInp.value = ''; smartInp.style.display = 'none'; }
    if (rawInp) { rawInp.value = ''; rawInp.style.display = 'none'; }

    const csvBtn = document.getElementById('btn-export-csv');
    if (csvBtn && csvBtn.dataset.smartCsvBound !== '1') {
      csvBtn.dataset.smartCsvBound = '1';
      csvBtn.addEventListener('click', e => {
        e.preventDefault();
        e.stopImmediatePropagation();
        exportFilteredInventoryCsv();
      }, true);
    }

    const tbody = document.getElementById('inv-tbody');
    if (tbody && !CState.invObserver) {
      CState.invObserver = new MutationObserver(() => {
        if (!isMutatingInvTable) enhanceAndFilterInventoryTable();
      });
      CState.invObserver.observe(tbody, { childList: true });
    }
    enhanceAndFilterInventoryTable();
  }

  return {
    S, E, CState, Idx, LAST_WORKLOG_KEY,
    invalidateIndexes, invalidateAuditIndex, ensureIndexes, ensureAuditIndex,
    injectConsoleStyles, debounce,
    normalizeExpr, hasMathOp, evalMathExpr, parseNumOrExpr, resolveMathInput, resolveAllCalcInputs,
    enhanceNumberInput, bindGlobalCalcSubmitGuard,
    normalizeFuzzy, levenshteinDist, isLikelyTypoPair, matchMultiKeywords, scorePrimaryMatch,
    mountSearchCombo, enhanceSelectElement, scanAndEnhanceAllControls,
    parseLocalYmd, formatLocalYmd, localTodayStr, diffDaysFromToday, formatCountdownBadge,
    sanitizeFirebaseKey, formatItemSpecHtml, formatItemSpecInline, findItemByCodeOrSpec,
    getOrderNo, selectHasValue, isWhExcelManagedItem, isWhExcelSyncedLot,
    getAvailableLotsForItem, getScheduleDeliveredToWhQty, getOutboundQtyForSched,
    getSmartLotOptions, confirmNegativeLotGuard, autoAllocateFifoFromList,
    emailToKey, genId, serverNow, ensureFirebaseRefs, formatLocationFlow, formatOrderTag,
    openReasonModal, buildItemOptionsHtml, getBomSteps, getStepInputs, commitMultiPath, switchTabSafe,
    stripAdminText, nextPreInvLot, resolveLotDisplayInvoice, resolveStepName,
    openColFilterPopover, closeColFilterPopover, decorateFilterableHeaders,
    applyNavReorgUi, isSimTabEl, hasRelJump, peekRelJump, pushRelJump, popRelJump, clearRelHistory, updateTraceBackBtn, execRelBack,
    scrollActiveNavIntoView, bindNavScrollAutoCenter, renderSyncHealthBadges,
    getInboundLotsFifoForMaterial, computeGlobalOrderMaterialAllocations,
    computeOrderMaterialFifo, getOrderMaterialPack,
    enhanceAndFilterInventoryTable, initSmartInventorySearch
  };
})();
