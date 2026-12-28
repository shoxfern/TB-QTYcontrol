/**
 * 現場物料與多階製程管理系統 - V6 源頭防呆、帳務健檢修復與零組件全追溯總成 (console.js)
 * ----------------------------------------------------------------------
 * V6 核心升級（從源頭杜絕異常＋內建主控台一鍵修復中心）：
 * 1. 主控台新增「🩺 帳務健檢與修復」分頁：免開腳本即可一鍵修復作廢漏沖銷、已結案未扣庫存、
 *    負數批號對沖歸零、拼字錯號安全合併（如 Carrer -> Carrier）與零組件待補扣。
 * 2. 負批號源頭防呆守門員：調撥／出貨／報廢／報工扣料前即時檢核來源批號餘量並提示替代正批。
 * 3. 拼字誤差防呆：料號主檔建檔即時以編輯距離偵測「數字相同、英文差 1~2 碼」錯號並預警。
 * 4. 完整整合零組件補扣（handleDeductComponentsStock）、批號追溯訂單連動（startTraceObserver），
 *    以及作廢零組件補扣單時自動清除 deductedTxId 防呆。
 * 5. 主控台手動結案支援同步扣除現貨庫存，避免再產生已結案未扣帳殘留。
 */

window.AppConsole = (function () {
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
    adminSubTab: 'schedules', // schedules | health | history | items | whitelist | audit
    schedViewFilter: 'OPEN',  // OPEN | CLOSED | ALL
    histEditSchedId: null,
    histSearchKw: '',
    histFilterMode: 'ALL_CLOSED', // ALL_CLOSED | HIST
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
    readinessUseScrapRate: false,
    reminderCollapsed: false,
    lastMasterSig: '',
    listenersAttached: false,
    publicWatcherAttached: false,
    bomObserver: null,
    domObserver: null,
    invObserver: null,
    readinessObserver: null,
    traceObserver: null
  };

  /* ==================== 0. 注入完整樣式 ==================== */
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

      /* 統一出貨評估分頁卡片 */
      .readiness-toolbar {
        display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap;
        background: #f8fafc; border: 1px solid var(--border); border-radius: 10px; padding: 10px 14px; margin-bottom: 12px;
      }
      .readiness-card {
        background: #fff; border: 1px solid var(--border); border-radius: 12px; padding: 14px;
        box-shadow: var(--shadow);
      }
      .readiness-card.light-GREEN { border-left: 5px solid #16a34a; }
      .readiness-card.light-YELLOW { border-left: 5px solid #d97706; }
      .readiness-card.light-RED, .readiness-card.light-ISSUE { border-left: 5px solid #dc2626; }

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
      .cal-ev-top { display: flex; justify-content: space-between; align-items: center; gap: 4px; font-weight: 800; }
      .cal-ev-sub { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-weight: 600; }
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
    `;
    document.head.appendChild(style);
  }

  /* ==================== 0.5 全站數字欄算式計算機（支援 9*10 -> 90） ==================== */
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
    tip.textContent = val === null ? '🧮 算式尚未完成...' : `🧮 = ${val}（按 Enter 套用）`;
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
    if (val === null) { input.setCustomValidity('請輸入正確數字或算式（例如 9*10）'); return false; }
    if (input.dataset.calcMin !== '' && val < Number(input.dataset.calcMin)) {
      input.value = String(val); input.setCustomValidity(`數值不可小於 ${input.dataset.calcMin}`); return false;
    }
    if (input.dataset.calcMax !== '' && val > Number(input.dataset.calcMax)) {
      input.value = String(val); input.setCustomValidity(`數值不可大於 ${input.dataset.calcMax}`); return false;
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
    if (!input.title) input.title = '支援算式，如 9*10';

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

  /* ==================== 0.6 全站統一相似模糊搜尋、拼字距離與下拉選單元件 ==================== */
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
    const placeholder = config.placeholder || (allowCustom ? '選擇或輸入...' : '🔍 搜尋或選擇...');
    const emptyHint = config.emptyHint || (allowCustom ? '尚無既有批號，可直接輸入' : '查無符合項目');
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
      hlIndex = -1;
      if (matchedCache.length === 0) {
        const msg = filterText ? (allowCustom ? `使用輸入值「${E.escapeHtml(filterText)}」` : `查無「${E.escapeHtml(filterText)}」`) : E.escapeHtml(emptyHint);
        menu.innerHTML = `<div class="wms-combo-empty">${msg}</div>`;
      } else {
        menu.innerHTML = matchedCache.slice(0, 100).map((o, idx) => `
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
    input.placeholder = '🔍 搜尋型號、圖號、料號...';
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
      hlIndex = -1;
      if (currentMatches.length === 0) {
        menu.innerHTML = `<div class="wms-combo-empty">查無「${E.escapeHtml(filterText)}」</div>`;
      } else {
        menu.innerHTML = currentMatches.slice(0, 100).map((o, idx) => {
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
    optObs.observe(select, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled'] });
    syncFromSelect();
  }

  function scanAndEnhanceAllControls(root = document) {
    if (!root || !root.querySelectorAll) return;
    if (root.tagName === 'SELECT') { enhanceSelectElement(root); return; }
    if (root.tagName === 'INPUT') { enhanceNumberInput(root); return; }
    root.querySelectorAll('select').forEach(enhanceSelectElement);
    root.querySelectorAll('input[type="number"]').forEach(enhanceNumberInput);
  }

  function startGlobalDomEnhancer() {
    bindGlobalCalcSubmitGuard();
    scanAndEnhanceAllControls(document);
    if (CState.domObserver) return;
    CState.domObserver = new MutationObserver(mutations => {
      mutations.forEach(m => { m.addedNodes.forEach(node => { if (node && node.nodeType === 1) scanAndEnhanceAllControls(node); }); });
    });
    CState.domObserver.observe(document.body, { childList: true, subtree: true });
  }

  /* ==================== 0.7 本地日期、圖號料號、負批號防呆守門員與共用工具 ==================== */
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
    if (isIssue) return `<span class="badge badge-red">⚠️ 異常暫停</span>`;
    if (isClosed) return `<span class="badge badge-raw">✅ 已出貨</span>`;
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
    return Object.values(S.transactions || {}).some(tx =>
      tx && tx.status === 'ACTIVE' && tx.txType === 'INBOUND' &&
      tx.location === 'WH' && tx.source === 'WH_LEDGER_SYNC' &&
      tx.itemCode === itemCode && String(tx.lotNo || '').trim() === String(lotNo).trim()
    );
  }

  function getAvailableLotsForItem(itemCode, location = 'FLOOR') {
    const map = location === 'WH' ? (S.computed.whLots || {}) : (S.computed.lots || {});
    const list = [];
    Object.keys(map).forEach(k => {
      if (k.startsWith(`${itemCode}||`)) {
        const lotNo = k.split('||')[1];
        const qty = E.roundQty(map[k]);
        if (Math.abs(qty) > 0.0001) list.push({ lotNo, qty });
      }
    });
    return list.sort((a, b) => {
      if (a.lotNo === 'INIT' || a.lotNo === 'WH-INIT') return -1;
      if (b.lotNo === 'INIT' || b.lotNo === 'WH-INIT') return 1;
      return a.lotNo.localeCompare(b.lotNo);
    });
  }

  function getSmartLotOptions(itemCode, primaryLoc = 'FLOOR', includeHistory = true) {
    if (!itemCode) return [];
    const primaryLabel = primaryLoc === 'WH' ? '🏬庫房' : '🏭現場';
    const otherLoc = primaryLoc === 'WH' ? 'FLOOR' : 'WH';
    const otherLabel = otherLoc === 'WH' ? '🏬庫房' : '🏭現場';
    const primaryMap = primaryLoc === 'WH' ? (S.computed.whLots || {}) : (S.computed.lots || {});
    const otherMap = otherLoc === 'WH' ? (S.computed.whLots || {}) : (S.computed.lots || {});

    const seen = new Set();
    const posOpts = [], negOpts = [], otherOpts = [], histOpts = [];

    Object.keys(primaryMap).sort().forEach(k => {
      if (!k.startsWith(`${itemCode}||`)) return;
      const lotNo = k.split('||')[1];
      const qty = E.roundQty(primaryMap[k]);
      if (Math.abs(qty) <= 0.0001) return;
      seen.add(lotNo);
      const opt = {
        value: lotNo, label: lotNo, display: lotNo, qty, isPrimaryPos: qty > 0,
        badge: qty > 0 ? `${primaryLabel}餘 ${qty}` : `${primaryLabel}負餘 ${qty}`,
        badgeCls: qty > 0 ? 'badge-green' : 'badge-red',
        searchText: `${lotNo} ${itemCode} ${qty}`.toLowerCase()
      };
      if (qty > 0) posOpts.push(opt); else negOpts.push(opt);
    });

    posOpts.sort((a, b) => (a.value === 'INIT' || a.value === 'WH-INIT') ? -1 : ((b.value === 'INIT' || b.value === 'WH-INIT') ? 1 : a.value.localeCompare(b.value)));

    if (includeHistory) {
      Object.keys(otherMap).sort().forEach(k => {
        if (!k.startsWith(`${itemCode}||`)) return;
        const lotNo = k.split('||')[1];
        const oQty = E.roundQty(otherMap[k]);
        if (seen.has(lotNo) || Math.abs(oQty) <= 0.0001) return;
        seen.add(lotNo);
        otherOpts.push({ value: lotNo, label: lotNo, display: lotNo, qty: 0, isPrimaryPos: false, badge: `${otherLabel}餘 ${oQty}`, badgeCls: 'badge-blue', searchText: `${lotNo} ${itemCode}`.toLowerCase() });
      });

      Object.values(S.transactions || {})
        .filter(tx => tx && tx.status === 'ACTIVE' && tx.itemCode === itemCode && tx.lotNo)
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        .forEach(tx => {
          if (seen.has(tx.lotNo)) return;
          seen.add(tx.lotNo);
          histOpts.push({ value: tx.lotNo, label: tx.lotNo, display: tx.lotNo, qty: 0, isPrimaryPos: false, badge: `歷史批號`, badgeCls: 'badge-raw', searchText: `${tx.lotNo} ${itemCode}`.toLowerCase() });
        });
    }
    return [...posOpts, ...negOpts, ...otherOpts, ...histOpts.slice(0, 15)];
  }

  /* 源頭防呆：扣帳／調撥／報廢／報工前檢查是否會造成負數批號 */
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
          `• ${ch.itemCode} [${ch.lotNo}]（${locTxt}）：現餘 ${avail}，${actionLabel} ${q} 後將變成負數 ${after}` +
          (posOthers.length ? `\n  👉 同庫別可用正批號：${posOthers.join('、')}` : '')
        );
      }
    });
    if (warnings.length === 0) return true;
    return confirm(
      `⚠️ 負數批號防呆提醒（避免扣錯批號產生負帳）：\n\n${warnings.join('\n')}\n\n` +
      `建議先按「取消」改選上方有正餘量的批號或拆批處理。\n若確認要強制${actionLabel}並產生負數批號，請按「確定」繼續。`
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
      else allocs.push({ lotNo: 'UNASSIGNED-NEG', qty: remain });
    }
    return allocs;
  }

  function emailToKey(email) { return String(email || '').trim().toLowerCase().replace(/\./g, ','); }
  function genId(prefix) { return `${prefix}-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`; }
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

  function openReasonModal({ title, message, warningHtml = '', placeholder = '請輸入原因（必填）', confirmText = '確認送出' }) {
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
        if (!val) { E.showToast('請務必填寫原因', 'error'); input.focus(); return; }
        close(val);
      });
    });
  }

  /* ==================== 0.8 統一全域跨訂單 FIFO 依序扣帳引擎 ==================== */
  function getInboundLotsFifoForMaterial(matCode) {
    const lotDateMap = {};
    Object.values(S.transactions || {}).forEach(tx => {
      if (!tx || tx.status !== 'ACTIVE' || tx.txType === 'REVERSAL' || tx.itemCode !== matCode || !tx.lotNo) return;
      const isSource = tx.txType === 'INBOUND' || (tx.txType === 'WORKLOG' && tx.isFinalStep) || (tx.txType === 'ADJUST' && Number(tx.goodQty) > 0);
      if (!isSource) return;
      const d = tx.txDate || '9999-99-99';
      if (!lotDateMap[tx.lotNo] || d < lotDateMap[tx.lotNo]) lotDateMap[tx.lotNo] = d;
    });

    const combined = {};
    const mergeMap = (m) => {
      Object.keys(m || {}).forEach(k => {
        if (!k.startsWith(`${matCode}||`)) return;
        const lotNo = k.split('||')[1];
        combined[lotNo] = E.roundQty((combined[lotNo] || 0) + (Number(m[k]) || 0));
      });
    };
    mergeMap(S.computed.whLots);
    mergeMap(S.computed.lots);

    let totalNeg = 0;
    const list = [];
    Object.keys(combined).forEach(lotNo => {
      const q = combined[lotNo];
      if (q > 0.0001) {
        list.push({
          lotNo,
          inDate: lotDateMap[lotNo] || (lotNo === 'INIT' || lotNo === 'WH-INIT' || lotNo === 'WH-前期餘額' ? '期初庫存' : '既有批號'),
          sortDate: lotDateMap[lotNo] || (lotNo === 'INIT' || lotNo === 'WH-INIT' || lotNo === 'WH-前期餘額' ? '0000-00-00' : '9999-99-99'),
          qty: q
        });
      } else if (q < -0.0001) {
        totalNeg = E.roundQty(totalNeg + Math.abs(q));
      }
    });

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
    const pool = {};
    const codes = new Set(Object.keys(S.items || {}));
    const addMapCodes = (m) => Object.keys(m || {}).forEach(k => { const c = k.split('||')[0]; if (c) codes.add(c); });
    addMapCodes(S.computed.whLots);
    addMapCodes(S.computed.lots);
    Object.keys(S.computed.whStock || {}).forEach(c => { if (c) codes.add(c); });
    Object.keys(S.computed.stock || {}).forEach(c => { if (c) codes.add(c); });
    codes.forEach(c => {
      pool[c] = getInboundLotsFifoForMaterial(c).map(l => ({ ...l }));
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
      outRows.push({ itemCode, lotNo: '待補進貨批號', inDate: '--', qty: remain, role: 'SHORTAGE' });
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
    const rows = [];
    const linkedOut = Object.values(S.transactions || {}).filter(tx => {
      if (!tx || tx.status !== 'ACTIVE' || tx.txType !== 'OUTBOUND') return false;
      if (tx.schedId && tx.schedId === sc.schedId) return true;
      if (!tx.schedId && sc.invoiceNo && tx.invoiceNo && String(tx.invoiceNo).toLowerCase() === String(sc.invoiceNo).toLowerCase() && tx.itemCode === sc.itemCode) return true;
      return false;
    });
    linkedOut.forEach(tx => {
      rows.push({ itemCode: tx.itemCode, lotNo: tx.lotNo || '歷史出貨', inDate: tx.txDate || '--', qty: E.roundQty(Number(tx.goodQty) || 0), role: 'FG_STOCK' });
      Object.values(S.transactions || {}).forEach(wk => {
        if (!wk || wk.status !== 'ACTIVE' || wk.txType !== 'WORKLOG' || wk.itemCode !== tx.itemCode || wk.lotNo !== tx.lotNo) return;
        (wk.consumedLots || []).forEach(c => {
          rows.push({ itemCode: c.itemCode, lotNo: c.lotNo || '--', inDate: wk.txDate || '--', qty: E.roundQty(Number(c.qty) || 0), role: 'RAW' });
        });
      });
    });
    return mergeBreakdownRows(rows);
  }

  function computeGlobalOrderMaterialAllocations(useScrapRate = false) {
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
      const hasBom = Boolean(bom && Array.isArray(bom.steps) && bom.steps.length > 0);

      if (!hasBom) {
        const res = consumeFromVirtualPool(pool, itemCode, needQty, isRoot ? 'FG_STOCK' : 'RAW', rowsOut, true);
        return { stockUsed: res.taken, produced: 0 };
      }

      const stockRes = consumeFromVirtualPool(pool, itemCode, needQty, isRoot ? 'FG_STOCK' : 'SEMI_STOCK', rowsOut, false);
      const toProduce = stockRes.remain;
      if (toProduce > 0.0001) {
        const nextVisit = new Set(visiting);
        nextVisit.add(itemCode);
        const steps = bom.steps.slice().sort((a, b) => (a.seq || 0) - (b.seq || 0));
        let factor = 1;
        steps.slice().reverse().forEach(st => {
          const sr = useScrapRate ? Math.min(89, Math.max(0, Number(st.scrapRate) || 0)) : 0;
          const stepNeed = useScrapRate ? E.roundQty((toProduce * factor) / Math.max(0.1, 1 - sr / 100)) : toProduce;
          if (useScrapRate) factor = factor / Math.max(0.1, 1 - sr / 100);
          (st.inputs || []).forEach(inp => {
            const u = Number(inp.qtyPerUnit) || 0;
            if (inp.itemCode && u > 0) {
              allocateRecursive(inp.itemCode, E.roundQty(stepNeed * u), false, depth + 1, rowsOut, nextVisit);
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

    return resultMap;
  }

  function computeOrderMaterialFifo(sc, precomputedMap = null) {
    if (!sc) return [];
    const map = precomputedMap || computeGlobalOrderMaterialAllocations();
    const pack = map[sc.schedId];
    return pack && Array.isArray(pack.rows) ? pack.rows : [];
  }

  function getOrderMaterialPack(sc, precomputedMap = null) {
    if (!sc) return { rows: [], fgUsed: 0, needProduce: 0 };
    const map = precomputedMap || computeGlobalOrderMaterialAllocations();
    return map[sc.schedId] || { rows: [], fgUsed: 0, needProduce: 0 };
  }

  function openEditMaterialBreakdownModal(schedId) {
    if (!S.auth.isAuthorized) return E.showToast('請先登入主控台', 'error');
    const sc = S.schedules && S.schedules[schedId];
    if (!sc) return E.showToast('找不到此筆排程', 'error');

    const currentRows = computeOrderMaterialFifo(sc).map(r => ({ ...r }));
    const itemOptsHtml = buildItemOptionsHtml(null, '', 'DUAL');

    const wrap = document.createElement('div');
    wrap.className = 'wms-modal-backdrop';
    wrap.innerHTML = `
      <div class="wms-modal wide">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
          <h3 style="margin:0;">🧾 修正訂單用料與進貨批號：${E.escapeHtml(getOrderNo(sc))} (${E.escapeHtml(sc.itemCode)})</h3>
          <button type="button" class="btn btn-outline btn-sm" id="mb-close-x">✕</button>
        </div>
        <div class="info-callout">
          系統預設依 <strong>出貨日順序＋先扣成品現貨＋跨單不重複 FIFO</strong> 自動配批；手動修正儲存後會鎖定保護，重跑 OPOR 同步也不會覆蓋。
        </div>
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
          <strong style="font-size:0.86rem;">料號 / 進貨批號 / 進貨日 / 用量</strong>
          <div style="display:flex; gap:6px;">
            <button type="button" class="btn btn-outline btn-sm" id="btn-mb-reset-fifo">↺ 還原自動 FIFO</button>
            <button type="button" class="btn btn-outline btn-sm" id="btn-mb-add-row">＋ 新增用料列</button>
          </div>
        </div>
        <div id="mb-rows-wrap"></div>
        <div class="wms-modal-actions">
          <button type="button" class="btn btn-outline" id="mb-cancel">取消</button>
          <button type="button" class="btn btn-primary" id="mb-save">💾 儲存手動修正</button>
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
        badge: `${l.inDate}｜餘${l.qty}`, badgeCls: 'badge-green',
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
      if (!confirm('確定清除手動修正，改回系統自動依跨單 FIFO 計算？')) return;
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
      E.showToast('已還原為自動 FIFO 配批', 'success');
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
        E.showToast('已儲存手動修正用料批號', 'success');
        openOrderDetailModal(schedId);
      } catch (err) { E.showToast('儲存失敗：' + err.message, 'error'); }
    });
  }

  /* ==================== 0.9 交庫房且達出貨日自動結案（同步扣除庫房非 Excel 批號） ==================== */
  function getScheduleDeliveredToWhQty(schedId) {
    let sum = 0;
    Object.values(S.transactions || {}).forEach(tx => {
      if (!tx || tx.status !== 'ACTIVE' || tx.txType === 'REVERSAL' || tx.schedId !== schedId) return;
      const isToWh = (tx.txType === 'TRANSFER' && tx.transferDir === 'FLOOR_TO_WH') ||
                     (tx.txType === 'WORKLOG' && tx.isFinalStep && tx.location === 'WH');
      if (isToWh) sum += Number(tx.goodQty) || 0;
    });
    return E.roundQty(sum);
  }

  async function checkAndAutoCloseSchedules() {
    if (!S.auth.isAuthorized || CState.isCheckingAutoClose) return;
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
    Object.entries(S.computed.whLots || {}).forEach(([k, q]) => {
      const qtyVal = E.roundQty(Number(q) || 0);
      if (qtyVal <= 0.0001) return;
      const [code, lotNo] = k.split('||');
      if (!code || !lotNo || isWhExcelSyncedLot(code, lotNo)) return;
      if (!whNonExcelPool[code]) whNonExcelPool[code] = [];
      whNonExcelPool[code].push({ lotNo, qty: qtyVal });
    });
    Object.values(whNonExcelPool).forEach(arr => {
      arr.sort((a, b) => (a.lotNo === 'WH-INIT' ? -1 : (b.lotNo === 'WH-INIT' ? 1 : a.lotNo.localeCompare(b.lotNo))));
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
          if (!globalAllocMap) globalAllocMap = computeGlobalOrderMaterialAllocations();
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
      E.showToast(`✅ 已自動結案 ${closedNames.length} 筆並同步扣除即時庫存`, 'success');
    } catch {} finally {
      CState.isCheckingAutoClose = false;
    }
  }

  async function handleReportOrResolveIssue(schedId) {
    if (!S.auth.isAuthorized) return E.showToast('請先登入主控台', 'error');
    const sc = S.schedules && S.schedules[schedId];
    if (!sc) return;

    const ts = serverNow(), logId = genId('LOGIS'), qId = genId('QIS');
    if (sc.issueFlag) {
      if (S.auth.role !== 'admin') return E.showToast('僅限管理員解除異常狀態', 'error');
      if (!confirm(`確定解除「${getOrderNo(sc)} (${sc.itemCode})」的異常標記？`)) return;
      const logRec = { logId, action: 'SCHED_ISSUE_CLEAR', refTxId: schedId, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason: '解除異常標記', serverTime: ts };
      await commitMultiPath({
        [`public_view/schedules/${schedId}/issueFlag`]: false,
        [`public_view/schedules/${schedId}/issueReason`]: '',
        [`public_view/schedules/${schedId}/status`]: 'OPEN',
        [`private_console/audit_logs/${logId}`]: logRec,
        [`private_console/sync_queue/${qId}`]: logRec,
        'private_console/sync_flags/mirrorDirty': true
      });
      E.showToast('已解除異常標記', 'success');
      return;
    }

    const reason = await openReasonModal({
      title: `⚠️ 回報出貨異常：${getOrderNo(sc)} (${sc.itemCode})`,
      message: '標記異常後將暫停自動結案，並在公開月曆與提醒列亮紅燈顯示原因。',
      placeholder: '請填寫異常原因（如：客戶延期、外觀不良扣留、短少 5 顆）',
      confirmText: '確認標記異常'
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
    E.showToast('已標記出貨異常並暫停自動結案', 'error');
  }

  /* ==================== 0.10 電腦 Excel 11 欄自動導入與範本下載 ==================== */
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
    if (!S.auth.isAuthorized) return E.showToast('請先登入主控台', 'error');
    const isAdmin = S.auth.role === 'admin';

    const wrap = document.createElement('div');
    wrap.className = 'wms-modal-backdrop';
    wrap.innerHTML = `
      <div class="wms-modal wide">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
          <h3 style="margin:0;">📥 電腦 Excel 批次導入</h3>
          <div style="display:flex; gap:6px;">
            <button type="button" class="btn btn-outline btn-sm" id="btn-dl-excel-tpl">⬇️ 下載 11 欄範本</button>
            <button type="button" class="btn btn-outline btn-sm" id="btn-imp-close-x">✕</button>
          </div>
        </div>
        <div class="info-callout" style="margin-top:8px;">
          欄位：<code>型號</code>、<code>料號</code>、<code>圖號</code>、<code>收到訂單日</code>、<code>PO NUMBER</code>、<code>PO LINE</code>、<code>訂單總數</code>、<code>INVOICE</code>、<code>出貨日</code>、<code>出貨數量</code>、<code>批號(選填)</code>。
        </div>
        <div class="form-row-2">
          <div>
            <label>導入用途</label>
            <select id="imp-mode" class="input" data-no-search="1">
              <option value="SCHEDULE" ${defaultMode === 'SCHEDULE' ? 'selected' : ''}>📅 匯入／更新「出貨排程」（同 PO+LINE 智慧沿用不重單）</option>
              <option value="OUTBOUND" ${defaultMode === 'OUTBOUND' ? 'selected' : ''}>🚚 匯入為「正式出貨扣帳」（自動 FIFO 配批）</option>
            </select>
          </div>
          <div id="imp-loc-col" class="${defaultMode === 'OUTBOUND' ? '' : 'hidden'}">
            <label>出貨扣帳庫別</label>
            <select id="imp-loc" class="input" data-no-search="1">
              <option value="WH">🏬 庫房帳</option>
              <option value="FLOOR">🏭 現場帳</option>
            </select>
          </div>
        </div>
        <div class="excel-drop-zone" id="imp-drop-zone">
          <div style="font-size:1.4rem;">📄</div>
          <div style="font-weight:700; margin:4px 0;">點擊選取 Excel (.xlsx/.xlsm/.csv) 或拖曳到此</div>
          <div class="muted" id="imp-file-name">尚未選擇檔案</div>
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

      if (isAdmin) {
        validRows.forEach(r => {
          const c = r._resolvedCode;
          if (!S.items[c] && !updates[`public_view/items/${c}`]) {
            updates[`public_view/items/${c}`] = { code: c, name: r.model || c, type: 'FG', unit: '顆', drawingNo: r.drawingNo, partNo: r.partNo, whInitialQty: 0, initialQty: 0, safetyStock: 20, note: 'Excel導入建檔', archived: false, updatedAt: ts };
            itemsTouched = true;
          } else if (S.items[c]) {
            if (r.drawingNo && !S.items[c].drawingNo) { updates[`public_view/items/${c}/drawingNo`] = r.drawingNo; itemsTouched = true; }
            if (r.partNo && !S.items[c].partNo) { updates[`public_view/items/${c}/partNo`] = r.partNo; itemsTouched = true; }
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
            drawingNo: r.drawingNo || (S.items[r._resolvedCode] && S.items[r._resolvedCode].drawingNo) || '',
            partNo: r.partNo || (S.items[r._resolvedCode] && S.items[r._resolvedCode].partNo) || '',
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
        const allocMapSnap = computeGlobalOrderMaterialAllocations();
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
              const fbLot = sanitizeFirebaseKey(r.poNumber ? `OUT-${r.poNumber}` : `OUT-${r.shipDate.replace(/-/g, '').slice(2)}`);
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
        if (S.ui.activeTab === 'admin') renderAdminPanel();
        if (S.ui.activeTab === 'field') renderFieldPanel();
      } catch (err) { E.showToast('導入失敗：' + err.message, 'error'); }
    });
  }

  /* ==================== 1. 資料庫寫入、導覽列拉桿置中與雲端同步健康燈 ==================== */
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

  async function commitMultiPath(updates) {
    if (!updates || Object.keys(updates).length === 0) return;
    if (S.isDemoMode) {
      Object.entries(updates).forEach(([path, val]) => {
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
          }
        }
      });
      if (typeof E.recomputeAndRender === 'function') E.recomputeAndRender();
      onDataUpdated();
      return;
    }

    ensureFirebaseRefs();
    if (!S.db) throw new Error('尚未連線至 Firebase 資料庫');
    await S.db.ref('/').update(updates);
  }

  function switchTabSafe(tabName) {
    if (typeof E.switchTab === 'function') {
      E.switchTab(tabName);
    } else {
      const btn = document.querySelector(`.nav-tab[data-tab="${tabName}"]`);
      if (btn) btn.click();
    }
    scrollActiveNavIntoView(tabName);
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
        return `<span class="sync-pill" title="尚未收到自動排程回報">${label} 待同步</span>`;
      }
      const ageHrs = (nowMs - Number(info.lastRunAt)) / 3600000;
      const isStale = ageHrs > SYNC_STALE_HOURS;
      const hasWarn = String(info.status || '').toUpperCase() === 'WARN' || (Array.isArray(info.failedFiles) && info.failedFiles.length > 0);
      const shortTime = String(info.lastRunStr || '').slice(5) || '--';

      let cls = 'ok', ico = '✅', tipExtra = '';
      if (hasWarn) {
        cls = 'err'; ico = '⚠️';
        tipExtra = `（有檔案未讀取：${(info.failedFiles || []).join(', ')}）`;
      } else if (isStale) {
        cls = 'warn'; ico = '🟠';
        tipExtra = `（已超過 ${Math.floor(ageHrs)} 小時未更新，請確認排程電腦是否開機）`;
      }
      const title = `${label}最後同步：${info.lastRunStr || '--'}${tipExtra}`;
      return `<span class="sync-pill ${cls}" title="${E.escapeHtml(title)}">${label} ${E.escapeHtml(shortTime)} ${ico}</span>`;
    };

    box.innerHTML = buildBadge('庫房', meta.wh_sync) + buildBadge('OPOR', meta.opor_sync);
  }

  /* ==================== 2. 即時庫存相似搜尋、圖料號顯示與連動 CSV 匯出 ==================== */
  let isMutatingInvTable = false;

  function enhanceAndFilterInventoryTable() {
    const tbody = document.getElementById('inv-tbody');
    if (!tbody || isMutatingInvTable) return;
    isMutatingInvTable = true;
    if (CState.invObserver) CState.invObserver.disconnect();
    try {
      tbody.querySelectorAll('tr.smart-empty-row').forEach(el => el.remove());

      const kw = CState.invSmartSearch.trim();
      const rows = Array.from(tbody.querySelectorAll('tr'));
      let visibleCount = 0;

      rows.forEach(tr => {
        const td0 = tr.querySelector('td');
        if (!td0 || td0.classList.contains('empty-state') || td0.colSpan > 1) return;

        const strongEl = td0.querySelector('strong');
        const code = tr.dataset.code || (strongEl ? strongEl.textContent.trim() : '');
        const it = code ? (S.items && S.items[code]) : null;

        if (it && (it.drawingNo || it.partNo) && !td0.querySelector('.spec-sub')) {
          td0.insertAdjacentHTML('beforeend', formatItemSpecHtml(it));
        }

        const haystack = [
          code,
          it ? (it.name || '') : '',
          it ? (it.drawingNo || '') : '',
          it ? (it.partNo || '') : '',
          it ? (it.note || '') : '',
          tr.textContent || ''
        ].join(' ');

        const matched = !kw || matchMultiKeywords(haystack, kw);
        tr.style.display = matched ? '' : 'none';
        if (matched) visibleCount++;
      });

      if (kw && rows.length > 0 && visibleCount === 0) {
        const trEmpty = document.createElement('tr');
        trEmpty.className = 'smart-empty-row';
        trEmpty.innerHTML = `<td colspan="8" class="empty-state">查無符合「${E.escapeHtml(kw)}」的型號、圖號、料號或批號</td>`;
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

    if (rows.length === 0) return E.showToast('目前篩選結果沒有可匯出的庫存資料', 'error');

    const esc = v => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`;
    const headers = ['型號', '品名', '圖號', '料號', '類別', '庫房帳', '現場帳', '全廠合計', '安全庫存', '批號餘量'];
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
    E.showToast(`已匯出 ${rows.length} 筆目前篩選的庫存資料`, 'success');
  }

  function initSmartInventorySearch() {
    const smartInp = document.getElementById('inv-smart-search');
    const rawInp = document.getElementById('inv-search');
    if (rawInp) rawInp.value = '';

    if (smartInp && smartInp.dataset.bound !== '1') {
      smartInp.dataset.bound = '1';
      smartInp.value = CState.invSmartSearch;
      smartInp.addEventListener('input', () => {
        CState.invSmartSearch = smartInp.value;
        enhanceAndFilterInventoryTable();
      });
    }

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

  /* ==================== [V6 第 1/3 段結束，請接著貼第 2/3 段] ==================== */
  /* ==================== 3. 統一出貨評估、公開提醒、出貨月曆、零組件展開與一鍵補扣 ==================== */
  function ensureCalendarTabAndPanel() {
    const nav = document.getElementById('main-nav');
    if (nav && !nav.querySelector('.nav-tab[data-tab="calendar"]')) {
      const readBtn = nav.querySelector('.nav-tab[data-tab="readiness"]');
      const calBtn = document.createElement('button');
      calBtn.type = 'button';
      calBtn.className = 'nav-tab';
      calBtn.dataset.tab = 'calendar';
      calBtn.textContent = '📅 出貨月曆';
      calBtn.addEventListener('click', () => {
        if (typeof E.switchTab === 'function') {
          E.switchTab('calendar');
        } else {
          document.querySelectorAll('.nav-tab').forEach(b => b.classList.toggle('active', b.dataset.tab === 'calendar'));
          document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('active', p.id === 'panel-calendar'));
          S.ui.activeTab = 'calendar';
        }
        renderCalendarPanel();
        scrollActiveNavIntoView('calendar');
      });
      if (readBtn && readBtn.nextSibling) nav.insertBefore(calBtn, readBtn.nextSibling);
      else nav.appendChild(calBtn);
    }

    const container = document.querySelector('main.container');
    if (container && !document.getElementById('panel-calendar')) {
      const sec = document.createElement('section');
      sec.id = 'panel-calendar';
      sec.className = 'tab-panel';
      sec.innerHTML = `<div id="calendar-mount"></div>`;
      const refPanel = document.getElementById('panel-readiness');
      if (refPanel && refPanel.nextSibling) container.insertBefore(sec, refPanel.nextSibling);
      else container.appendChild(sec);
    }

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
    if (isIssue) return { light: 'ISSUE', label: '異常', missingCount: rem, shortageText: sc.issueReason || '已標記異常' };
    if (sc.status === 'CLOSED' || sc.status === 'AUTO_CLOSED' || rem <= 0.0001) {
      return { light: 'CLOSED', label: '已出貨', missingCount: 0, shortageText: '' };
    }

    const pack = getOrderMaterialPack(sc, allocMap);
    const shortRows = (pack.rows || []).filter(r => r.role === 'SHORTAGE' || r.lotNo === '待補進貨批號');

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
      return { light: 'YELLOW', label: '趕工風險', missingCount: 0, shortageText: `尚需生產 ${pack.needProduce} 顆且交期逼近` };
    }
    return { light: 'GREEN', label: '足夠', missingCount: 0, shortageText: '' };
  }

  let isRenderingReadiness = false;

  function renderUnifiedReadinessPanel(preAllocMap = null) {
    const listEl = document.getElementById('readiness-list');
    if (!listEl || isRenderingReadiness) return;
    isRenderingReadiness = true;
    try {
      const allocMap = preAllocMap || computeGlobalOrderMaterialAllocations(CState.readinessUseScrapRate);
      const openScheds = Object.values(S.schedules || {})
        .filter(sc => {
          if (!sc) return false;
          const info = getScheduleLightInfo(sc, allocMap);
          return info.light !== 'CLOSED';
        })
        .sort((a, b) => {
          const da = /^\d{4}-\d{2}-\d{2}$/.test(a.dueDate || '') ? a.dueDate : '9999-99-99';
          const db = /^\d{4}-\d{2}-\d{2}$/.test(b.dueDate || '') ? b.dueDate : '9999-99-99';
          return da.localeCompare(db) || (Number(a.priority || 50) - Number(b.priority || 50)) || String(a.schedId).localeCompare(String(b.schedId));
        });

      const cntGreen = openScheds.filter(s => getScheduleLightInfo(s, allocMap).light === 'GREEN').length;
      const cntYellow = openScheds.filter(s => getScheduleLightInfo(s, allocMap).light === 'YELLOW').length;
      const cntRed = openScheds.filter(s => ['RED', 'ISSUE'].includes(getScheduleLightInfo(s, allocMap).light)).length;

      const lightBadgeMap = {
        GREEN: `<span class="badge badge-green">🟢 備料足夠</span>`,
        YELLOW: `<span class="badge badge-yellow">🟡 趕工風險</span>`,
        RED: `<span class="badge badge-red">🔴 缺料不足</span>`,
        ISSUE: `<span class="badge badge-red">⚠️ 異常暫停</span>`
      };

      const toolbarHtml = `
        <div class="readiness-toolbar">
          <div style="display:flex; gap:10px; flex-wrap:wrap; align-items:center; font-size:0.86rem;">
            <strong>統一跨單 FIFO 評估（與出貨月曆同步）</strong>
            <span class="badge badge-green">🟢 足夠 ${cntGreen}</span>
            <span class="badge badge-yellow">🟡 風險 ${cntYellow}</span>
            <span class="badge badge-red">🔴 缺料/異常 ${cntRed}</span>
          </div>
          <label style="display:inline-flex; align-items:center; gap:6px; font-size:0.83rem; font-weight:700; cursor:pointer;">
            <input type="checkbox" id="chk-readiness-scrap" ${CState.readinessUseScrapRate ? 'checked' : ''} />
            計入 BOM 站別不良率損耗緩衝
          </label>
        </div>`;

      if (openScheds.length === 0) {
        listEl.innerHTML = toolbarHtml + `<div class="empty-state">目前沒有待出貨排程。</div>`;
      } else {
        listEl.innerHTML = toolbarHtml + openScheds.map(sc => {
          const info = getScheduleLightInfo(sc, allocMap);
          const pack = getOrderMaterialPack(sc, allocMap);
          const it = S.items && S.items[sc.itemCode];
          const qty = E.roundQty(Number(sc.qty) || 0);
          const shipped = E.roundQty(Number(sc.shippedQty) || 0);
          const rem = E.roundQty(Math.max(0, qty - shipped));
          const wh = E.roundQty((S.computed.whStock && S.computed.whStock[sc.itemCode]) || 0);
          const fl = E.roundQty((S.computed.stock && S.computed.stock[sc.itemCode]) || 0);
          const lineTag = sc.poLine ? `#${sc.poLine}` : '';
          const rows = pack.rows || [];

          const lotHtml = rows.slice(0, 8).map(r => {
            const cls = r.role === 'FG_STOCK' ? 'is-fg' : (r.role === 'SHORTAGE' || r.lotNo === '待補進貨批號' ? 'is-short' : '');
            return `<span class="lot-chip-mini ${cls}">${E.escapeHtml(r.itemCode)}: ${E.escapeHtml(r.lotNo)} (${r.qty})</span>`;
          }).join('') + (rows.length > 8 ? `<span class="muted">...共${rows.length}批</span>` : '');

          return `
            <div class="readiness-card light-${info.light}">
              <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px; flex-wrap:wrap;">
                <div>
                  <strong style="font-size:1.02rem;">${E.escapeHtml(getOrderNo(sc) + lineTag)}</strong>
                  ${sc.invoiceNo ? `<span class="badge badge-blue" style="margin-left:4px;">${E.escapeHtml(sc.invoiceNo)}</span>` : ''}
                  <span style="margin-left:6px; font-weight:700;">${E.escapeHtml(sc.itemCode)}</span>
                  <span class="muted" style="font-size:0.84rem; margin-left:6px;">待出 <strong>${rem}</strong> / 總 ${qty}</span>
                  ${formatItemSpecHtml(it || { drawingNo: sc.drawingNo, partNo: sc.partNo })}
                </div>
                <div style="display:flex; gap:6px; align-items:center; flex-wrap:wrap;">
                  ${formatCountdownBadge(sc.dueDate, false, info.light === 'ISSUE')}
                  ${lightBadgeMap[info.light] || ''}
                  <button type="button" class="btn btn-outline btn-sm" data-rd-detail="${E.escapeHtml(sc.schedId)}">🔍 詳情與配批</button>
                </div>
              </div>
              <div style="font-size:0.82rem; color:var(--muted); margin-top:6px; display:flex; gap:12px; flex-wrap:wrap;">
                <span>出貨日：<strong>${E.escapeHtml(sc.dueDate || '待排期')}</strong></span>
                <span>成品現貨：庫房 <strong>${wh}</strong> / 現場 <strong>${fl}</strong></span>
                <span>本批成品抵扣：<strong>${pack.fgUsed || 0}</strong> ｜ 需生產展開：<strong>${pack.needProduce || 0}</strong></span>
              </div>
              ${info.shortageText ? `<div class="${info.light === 'YELLOW' ? 'yellow-callout' : 'warn-callout'}" style="margin:8px 0 6px;">${info.light === 'YELLOW' ? '⚠️' : '🚨'} ${E.escapeHtml(info.shortageText)}</div>` : ''}
              <div style="margin-top:6px;">${lotHtml || '<span class="muted">無需額外用料</span>'}</div>
            </div>`;
        }).join('');
      }

      const chk = listEl.querySelector('#chk-readiness-scrap');
      if (chk) {
        chk.addEventListener('change', () => {
          CState.readinessUseScrapRate = chk.checked;
          renderUnifiedReadinessPanel();
        });
      }
      listEl.querySelectorAll('[data-rd-detail]').forEach(btn => {
        btn.addEventListener('click', () => openOrderDetailModal(btn.dataset.rdDetail));
      });
    } finally {
      isRenderingReadiness = false;
    }
  }

  function startReadinessObserver() {
    const listEl = document.getElementById('readiness-list');
    if (!listEl || CState.readinessObserver) return;
    CState.readinessObserver = new MutationObserver(() => {
      if (!isRenderingReadiness && !listEl.querySelector('.readiness-toolbar')) {
        renderUnifiedReadinessPanel();
      }
    });
    CState.readinessObserver.observe(listEl, { childList: true });
  }

  function getGroupedOrderPacks(preAllocMap = null) {
    const allocMap = preAllocMap || computeGlobalOrderMaterialAllocations();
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

  function renderShipReminderBar(preAllocMap = null) {
    ensureCalendarTabAndPanel();
    const bar = document.getElementById('ship-reminder-bar');
    if (!bar) return;

    const allocMap = preAllocMap || computeGlobalOrderMaterialAllocations();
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
    const titleTxt = hasOverdue ? '🚨 逾期 / 7天內出貨提醒' : '🔔 7天內出貨提醒';

    bar.innerHTML = `
      <div class="ship-reminder-head">
        <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
          <strong>${titleTxt}</strong>
          <span class="muted">共 <strong>${alerts.length}</strong> 批</span>
        </div>
        <div style="display:flex; gap:6px; align-items:center;">
          <button type="button" class="btn btn-primary btn-sm" id="btn-rem-goto-cal">📅 出貨月曆</button>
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

    bar.querySelector('#btn-rem-goto-cal').addEventListener('click', () => switchTabSafe('calendar'));
    bar.querySelector('#btn-rem-toggle').addEventListener('click', () => {
      CState.reminderCollapsed = !CState.reminderCollapsed;
      renderShipReminderBar(allocMap);
    });
    bar.querySelectorAll('[data-open-sched]').forEach(btn => {
      btn.addEventListener('click', () => openOrderDetailModal(btn.dataset.openSched));
    });
  }

  function renderCalendarPanel() {
    ensureCalendarTabAndPanel();
    const mount = document.getElementById('calendar-mount');
    if (!mount) return;

    const allocMap = computeGlobalOrderMaterialAllocations();
    const isAdmin = S.auth.isAuthorized && S.auth.role === 'admin';

    mount.innerHTML = `
      <div class="panel-header">
        <h2>📅 出貨排程月曆與出貨查詢</h2>
        <div class="panel-actions">
          ${S.auth.isAuthorized ? `<button type="button" class="btn btn-outline btn-sm" id="btn-cal-import">📥 Excel 導入</button>` : ''}
          ${isAdmin ? `<button type="button" class="btn btn-primary btn-sm" id="btn-cal-new-order">＋ 新增排程</button>` : ''}
        </div>
      </div>

      <div class="cal-view-switch">
        <button type="button" class="cal-view-btn ${CState.calViewMode === 'CALENDAR' ? 'active' : ''}" data-cview="CALENDAR">📅 月曆檢視（含歷史已出貨）</button>
        <button type="button" class="cal-view-btn ${CState.calViewMode === 'SEARCH' ? 'active' : ''}" data-cview="SEARCH">🔎 全部出貨搜尋（查舊單／點批號反查／區分已出未出）</button>
      </div>

      <div id="cal-body-mount"></div>`;

    mount.querySelectorAll('[data-cview]').forEach(btn => {
      btn.addEventListener('click', () => {
        CState.calViewMode = btn.dataset.cview;
        renderCalendarPanel();
      });
    });

    const impBtn = mount.querySelector('#btn-cal-import');
    if (impBtn) impBtn.addEventListener('click', () => openExcelImportModal('SCHEDULE'));
    const newBtn = mount.querySelector('#btn-cal-new-order');
    if (newBtn) newBtn.addEventListener('click', () => openCreateOrderModal());

    const bodyMount = mount.querySelector('#cal-body-mount');
    if (CState.calViewMode === 'SEARCH') {
      renderAllShipmentsSearch(bodyMount, allocMap);
    } else {
      renderCalendarGrid(bodyMount, allocMap);
    }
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
              <span>${lightIco[info.light] || '⚪'}${soonBell} ${E.escapeHtml(getOrderNo(sc) + lineTag)}</span>
              <span>${E.escapeHtml(info.label)}</span>
            </div>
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
            <span>🟡 風險</span>
            <span>🔴 不足</span>
            <span>⚠️ 異常</span>
            <span>✅ 已出貨</span>
            <label style="display:inline-flex; align-items:center; gap:5px; cursor:pointer; font-weight:700; color:var(--text);">
              <input type="checkbox" id="cal-toggle-closed" ${CState.calShowClosed ? 'checked' : ''} />
              保留顯示已出貨紀錄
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
        <h3 style="margin:0 0 10px;">🔔 7天內待出貨 / 異常清單（${upcomingList.length} 批）</h3>
        ${upcomingList.length === 0 ? `<div class="empty-state">目前 7 天內無緊急或異常出貨排程。</div>` : `
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>PO#LINE / INV</th><th>出貨日</th><th>狀態</th><th>型號</th><th class="num">出貨數(欠)</th><th>評估</th><th>操作</th></tr></thead>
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
                      <td><strong>${E.escapeHtml(sc.itemCode)}</strong>${formatItemSpecHtml(S.items[sc.itemCode])}</td>
                      <td class="num"><strong>${qty}</strong> <span class="muted">(欠${rem})</span></td>
                      <td>${lightIco[info.light] || ''} ${E.escapeHtml(info.label)}</td>
                      <td><button type="button" class="btn btn-outline btn-sm" data-cal-sched="${E.escapeHtml(sc.schedId)}">🔍 詳情與用料</button></td>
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
        const haystack = [
          sc.schedId, getOrderNo(sc), sc.poLine || '', sc.invoiceNo || '',
          sc.itemCode, it ? (it.name || '') : '', sc.drawingNo || (it && it.drawingNo) || '',
          sc.partNo || (it && it.partNo) || '', sc.dueDate || '', sc.orderDate || '',
          sc.note || '', sc.closedReason || '', matSearchTxt
        ].join(' ');
        const isClosed = info.light === 'CLOSED';
        const isIssue = info.light === 'ISSUE';
        return { sc, info, pack, it, haystack, isClosed, isIssue };
      })
      .sort((a, b) => {
        const da = /^\d{4}-\d{2}-\d{2}$/.test(a.sc.dueDate || '') ? a.sc.dueDate : '0000-00-00';
        const db = /^\d{4}-\d{2}-\d{2}$/.test(b.sc.dueDate || '') ? b.sc.dueDate : '0000-00-00';
        return db.localeCompare(da) || String(b.sc.schedId).localeCompare(String(a.sc.schedId));
      });

    const cntAll = allEntries.length;
    const cntOpen = allEntries.filter(x => !x.isClosed && !x.isIssue).length;
    const cntClosed = allEntries.filter(x => x.isClosed).length;
    const cntIssue = allEntries.filter(x => x.isIssue).length;

    bodyMount.innerHTML = `
      <div class="card">
        <div class="ship-search-grid">
          <input type="text" id="ship-search-kw" class="input" value="${E.escapeHtml(CState.shipSearchKw)}" placeholder="🔍 搜尋 PO、INVOICE、型號、圖號、料號，或點擊任一原料批號一鍵反查..." autocomplete="off" />
          <input type="date" id="ship-search-from" class="input" value="${E.escapeHtml(CState.shipSearchFrom)}" title="起始出貨日" />
          <input type="date" id="ship-search-to" class="input" value="${E.escapeHtml(CState.shipSearchTo)}" title="結束出貨日" />
          <div style="display:flex; gap:6px;">
            <button type="button" class="btn btn-outline btn-sm" id="btn-ship-search-clear">清除</button>
            <button type="button" class="btn btn-outline btn-sm" id="btn-ship-search-csv">⬇️ 匯出CSV</button>
          </div>
        </div>

        <div class="chip-group" id="ship-status-chips" style="margin-bottom:10px;">
          <button type="button" class="chip ${CState.shipSearchStatus === 'ALL' ? 'active' : ''}" data-sstat="ALL">全部 (${cntAll})</button>
          <button type="button" class="chip ${CState.shipSearchStatus === 'OPEN' ? 'active' : ''}" data-sstat="OPEN">📌 尚未出貨 (${cntOpen})</button>
          <button type="button" class="chip ${CState.shipSearchStatus === 'CLOSED' ? 'active' : ''}" data-sstat="CLOSED">✅ 已出貨紀錄 (${cntClosed})</button>
          <button type="button" class="chip chip-danger ${CState.shipSearchStatus === 'ISSUE' ? 'active' : ''}" data-sstat="ISSUE">⚠️ 異常 (${cntIssue})</button>
        </div>

        <div id="ship-search-summary" class="muted" style="font-size:0.84rem; margin-bottom:8px;"></div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>出貨狀態</th>
                <th>出貨日 / 接單日</th>
                <th>PO#LINE / INVOICE</th>
                <th>型號（圖號／料號）</th>
                <th class="num">已出 / 總數</th>
                <th>使用用料與進貨批號（點擊批號一鍵反查）</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody id="ship-search-tbody"></tbody>
          </table>
        </div>
      </div>`;

    const kwInp = bodyMount.querySelector('#ship-search-kw');
    const fromInp = bodyMount.querySelector('#ship-search-from');
    const toInp = bodyMount.querySelector('#ship-search-to');
    const tbody = bodyMount.querySelector('#ship-search-tbody');
    const sumEl = bodyMount.querySelector('#ship-search-summary');
    let lastFiltered = [];

    const lightLabelMap = {
      CLOSED: `<span class="badge badge-raw">✅ 已出貨</span>`,
      GREEN: `<span class="badge badge-green">🟢 未出・足夠</span>`,
      YELLOW: `<span class="badge badge-yellow">🟡 未出・風險</span>`,
      RED: `<span class="badge badge-red">🔴 未出・缺料</span>`,
      ISSUE: `<span class="badge badge-red">⚠️ 異常</span>`
    };

    const renderFilteredRows = () => {
      const kw = CState.shipSearchKw.trim();
      const st = CState.shipSearchStatus;
      const dFrom = CState.shipSearchFrom;
      const dTo = CState.shipSearchTo;

      lastFiltered = allEntries.filter(x => {
        if (st === 'OPEN' && (x.isClosed || x.isIssue)) return false;
        if (st === 'CLOSED' && !x.isClosed) return false;
        if (st === 'ISSUE' && !x.isIssue) return false;
        if (dFrom && (!/^\d{4}-\d{2}-\d{2}$/.test(x.sc.dueDate || '') || x.sc.dueDate < dFrom)) return false;
        if (dTo && (!/^\d{4}-\d{2}-\d{2}$/.test(x.sc.dueDate || '') || x.sc.dueDate > dTo)) return false;
        if (kw && !matchMultiKeywords(x.haystack, kw)) return false;
        return true;
      });

      const fOpen = lastFiltered.filter(x => !x.isClosed).length;
      const fClosed = lastFiltered.filter(x => x.isClosed).length;
      sumEl.innerHTML = `符合條件共 <strong>${lastFiltered.length}</strong> 筆（未出貨 <strong>${fOpen}</strong> 筆、已出貨 <strong>${fClosed}</strong> 筆）`;

      if (lastFiltered.length === 0) {
        tbody.innerHTML = `<tr><td colspan="7" class="empty-state">查無符合條件的出貨資料。</td></tr>`;
        return;
      }

      tbody.innerHTML = lastFiltered.map(({ sc, info, pack, it }) => {
        const qty = E.roundQty(Number(sc.qty) || 0);
        const shipped = E.roundQty(Number(sc.shippedQty) || 0);
        const rows = pack.rows || [];
        const lotTagsHtml = rows.length === 0
          ? `<span class="muted">尚無用料紀錄</span>`
          : rows.slice(0, 6).map(r => {
              const isShort = r.role === 'SHORTAGE' || r.lotNo === '待補進貨批號';
              const cls = r.role === 'FG_STOCK' ? 'is-fg' : (isShort ? 'is-short' : '');
              const clickAttr = (!isShort && r.lotNo && r.lotNo !== '--') ? `data-pick-lot="${E.escapeHtml(r.lotNo)}" title="點擊反查所有使用批號 ${E.escapeHtml(r.lotNo)} 的訂單"` : '';
              return `<span class="lot-chip-mini ${cls} ${clickAttr ? 'clickable' : ''}" ${clickAttr}>${E.escapeHtml(r.itemCode)}: ${E.escapeHtml(r.lotNo)} (${r.qty})</span>`;
            }).join('') + (rows.length > 6 ? `<span class="muted">...共${rows.length}批</span>` : '');

        return `
          <tr>
            <td>${lightLabelMap[info.light] || info.label}${sc.closedReason ? `<div class="muted" style="font-size:0.72rem;">${E.escapeHtml(sc.closedReason)}</div>` : ''}</td>
            <td><strong>${E.escapeHtml(sc.dueDate || '待排期')}</strong>${sc.orderDate ? `<div class="muted" style="font-size:0.75rem;">接單 ${E.escapeHtml(sc.orderDate)}</div>` : ''}</td>
            <td><strong>${E.escapeHtml(getOrderNo(sc))}${sc.poLine ? '#' + E.escapeHtml(sc.poLine) : ''}</strong>${sc.invoiceNo ? `<div><span class="badge badge-blue">${E.escapeHtml(sc.invoiceNo)}</span></div>` : ''}</td>
            <td><strong>${E.escapeHtml(sc.itemCode)}</strong>${formatItemSpecHtml(it || { drawingNo: sc.drawingNo, partNo: sc.partNo })}</td>
            <td class="num"><strong>${shipped}</strong> / ${qty}</td>
            <td style="max-width:340px;">${lotTagsHtml}</td>
            <td><button type="button" class="btn btn-outline btn-sm" data-sopen="${E.escapeHtml(sc.schedId)}">🔍 詳情</button></td>
          </tr>`;
      }).join('');

      tbody.querySelectorAll('[data-sopen]').forEach(btn => {
        btn.addEventListener('click', () => openOrderDetailModal(btn.dataset.sopen));
      });
      tbody.querySelectorAll('[data-pick-lot]').forEach(el => {
        el.addEventListener('click', () => {
          const lot = el.dataset.pickLot;
          CState.shipSearchKw = lot;
          CState.shipSearchStatus = 'ALL';
          kwInp.value = lot;
          bodyMount.querySelectorAll('[data-sstat]').forEach(b => b.classList.toggle('active', b.dataset.sstat === 'ALL'));
          renderFilteredRows();
          E.showToast(`已反查所有使用批號「${lot}」的出貨紀錄`, 'info');
        });
      });
    };

    kwInp.addEventListener('input', () => { CState.shipSearchKw = kwInp.value; renderFilteredRows(); });
    fromInp.addEventListener('change', () => { CState.shipSearchFrom = fromInp.value; renderFilteredRows(); });
    toInp.addEventListener('change', () => { CState.shipSearchTo = toInp.value; renderFilteredRows(); });
    bodyMount.querySelectorAll('[data-sstat]').forEach(btn => {
      btn.addEventListener('click', () => {
        CState.shipSearchStatus = btn.dataset.sstat;
        bodyMount.querySelectorAll('[data-sstat]').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        renderFilteredRows();
      });
    });
    bodyMount.querySelector('#btn-ship-search-clear').addEventListener('click', () => {
      CState.shipSearchKw = ''; CState.shipSearchStatus = 'ALL'; CState.shipSearchFrom = ''; CState.shipSearchTo = '';
      renderAllShipmentsSearch(bodyMount, allocMap);
    });
    bodyMount.querySelector('#btn-ship-search-csv').addEventListener('click', () => {
      const headers = ['狀態', '出貨日', '接單日', 'PO', 'LINE', 'INVOICE', '型號', '圖號', '料號', '已出數', '訂單數', '使用用料與批號', '備註'];
      const esc = (v) => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`;
      const csvLines = [headers.map(esc).join(',')];
      lastFiltered.forEach(({ sc, info, pack, it }) => {
        const lotsTxt = (pack.rows || []).map(r => `${r.itemCode}[${r.lotNo}:${r.inDate}]x${r.qty}`).join(' | ');
        csvLines.push([
          info.light === 'CLOSED' ? '已出貨' : info.label,
          sc.dueDate || '', sc.orderDate || '', getOrderNo(sc), sc.poLine || '', sc.invoiceNo || '',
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

  /* ==================== 3.5 成品零組件追溯、同步扣帳、已結案補扣與批號追溯連動 ==================== */
  function isComponentDeductedActive(comp) {
    if (!comp || !comp.deductedTxId) return false;
    const tx = S.transactions && S.transactions[comp.deductedTxId];
    return Boolean(tx && tx.status === 'ACTIVE');
  }

  function findInboundInfoForLot(itemCode, lotNo) {
    const code = String(itemCode || '').trim();
    const lot = String(lotNo || '').trim();
    if (!code || !lot || lot === '--' || lot === '待補進貨批號') return null;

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

    const lotLow = lot.toLowerCase();
    const txs = Object.values(S.transactions || {}).filter(tx =>
      tx && tx.status === 'ACTIVE' && tx.txType !== 'REVERSAL' &&
      tx.itemCode === code && String(tx.lotNo || '').trim().toLowerCase() === lotLow
    );

    const sources = txs.filter(tx =>
      tx.txType === 'INBOUND' ||
      (tx.txType === 'WORKLOG' && tx.isFinalStep) ||
      (tx.txType === 'ADJUST' && Number(tx.goodQty) > 0)
    ).sort((a, b) => String(a.txDate || '9999').localeCompare(String(b.txDate || '9999')));

    if (sources.length === 0) return null;

    const auditByRef = {};
    Object.values(CState.auditLogs || {}).forEach(l => {
      if (l && l.refTxId && !auditByRef[l.refTxId]) auditByRef[l.refTxId] = l;
    });

    const first = sources[0];
    const totalQty = E.roundQty(sources.reduce((acc, t) => acc + (Number(t.goodQty) || 0), 0));
    const locSet = new Set(sources.map(t => t.location === 'WH' ? '🏬庫房' : '🏭現場'));
    const detailParts = [];
    sources.forEach(t => {
      const aud = auditByRef[t.txId];
      if (t.sourceFile) detailParts.push(`檔:${t.sourceFile}`);
      else if (aud && aud.customerOrTarget) detailParts.push(aud.customerOrTarget);
      else if (t.txType === 'WORKLOG') detailParts.push(`站別:${t.stepName || '末站報工'}`);
      else if (t.operatorAlias) detailParts.push(t.operatorAlias);
    });
    const uniqDetails = Array.from(new Set(detailParts.filter(Boolean)));
    const typeLabel = first.txType === 'WORKLOG' ? '⚙️ 報工產出' : (first.txType === 'ADJUST' ? '⚖️ 盤點補入' : '📥 進貨入庫');

    return {
      typeLabel,
      inDate: first.txDate || '--',
      qty: totalQty,
      sourceText: `${Array.from(locSet).join('/')}${uniqDetails.length ? '｜' + uniqDetails.join('、') : ''}`,
      txIds: sources.map(t => t.txId),
      isWorklog: first.txType === 'WORKLOG'
    };
  }

  function resolveComponentsForBreakdownRow(row) {
    if (!row || !row.itemCode) return { mode: 'NONE', modeLabel: '無資料', selfInbound: null, items: [] };
    const code = String(row.itemCode).trim();
    const lot = String(row.lotNo || '').trim();
    const lotLow = lot.toLowerCase();
    const selfInbound = findInboundInfoForLot(code, lot);

    if (Array.isArray(row.components) && row.components.length > 0) {
      return {
        mode: 'MANUAL',
        modeLabel: '已鎖定零組件明細',
        selfInbound,
        items: row.components.map(c => {
          const liveIn = findInboundInfoForLot(c.itemCode, c.lotNo);
          return {
            itemCode: c.itemCode,
            lotNo: c.lotNo || '--',
            inDate: c.inDate || (liveIn ? liveIn.inDate : '--'),
            qty: E.roundQty(Number(c.qty) || 0),
            sourceText: c.sourceNote || (liveIn ? `${liveIn.typeLabel}｜${liveIn.sourceText}` : '手動補登紀錄'),
            subHint: '',
            txIds: liveIn ? liveIn.txIds : [],
            deductedTxId: isComponentDeductedActive(c) ? c.deductedTxId : '',
            liveIn
          };
        })
      };
    }

    const wkList = Object.values(S.transactions || {}).filter(tx =>
      tx && tx.status === 'ACTIVE' && tx.txType === 'WORKLOG' &&
      tx.itemCode === code && String(tx.lotNo || '').trim().toLowerCase() === lotLow
    );

    const consumedMap = {};
    let wkTotalGood = 0;
    wkList.forEach(wk => {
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
    });

    const wkItems = Object.values(consumedMap);
    if (wkItems.length > 0) {
      return {
        mode: 'WORKLOG',
        modeLabel: `報工實耗追溯${wkTotalGood > 0 ? `（該批報工產出 ${wkTotalGood}）` : ''}`,
        selfInbound,
        items: wkItems.map(ci => {
          const liveIn = findInboundInfoForLot(ci.itemCode, ci.lotNo);
          let subHint = '';
          if (liveIn && liveIn.isWorklog) {
            const subWks = Object.values(S.transactions || {}).filter(tx =>
              tx && tx.status === 'ACTIVE' && tx.txType === 'WORKLOG' &&
              tx.itemCode === ci.itemCode && String(tx.lotNo || '').trim().toLowerCase() === String(ci.lotNo).toLowerCase()
            );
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
              : `報工扣料單 ${ci.wkIds.join(', ')}（查無原始進貨單，可點修改補填）`,
            subHint,
            txIds: liveIn ? liveIn.txIds : [],
            deductedTxId: ci.wkIds[0] || '',
            liveIn
          };
        })
      };
    }

    const bom = S.boms && S.boms[code];
    if (bom && Array.isArray(bom.steps) && bom.steps.length > 0) {
      const bomMap = {};
      const rowQty = E.roundQty(Number(row.qty) || 0);
      bom.steps.forEach(st => {
        const inps = Array.isArray(st.inputs) ? st.inputs : Object.values(st.inputs || {});
        inps.forEach(inp => {
          if (!inp || !inp.itemCode || Number(inp.qtyPerUnit) <= 0) return;
          bomMap[inp.itemCode] = E.roundQty((bomMap[inp.itemCode] || 0) + E.roundQty(rowQty * Number(inp.qtyPerUnit)));
        });
      });
      const bomKeys = Object.keys(bomMap);
      if (bomKeys.length > 0) {
        return {
          mode: 'BOM_REF',
          modeLabel: 'BOM 結構參考（尚無此批報工紀錄，可點右側修改補填實際進貨批號）',
          selfInbound,
          items: bomKeys.map(mCode => {
            const recentLots = getInboundLotsFifoForMaterial(mCode);
            const hint = recentLots.length
              ? `目前庫存批參考：${recentLots.slice(0, 2).map(l => `${l.lotNo}(${l.inDate})`).join('、')}`
              : '目前無庫存批號紀錄';
            return {
              itemCode: mCode,
              lotNo: '待補填實際批號',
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

    return {
      mode: 'DIRECT',
      modeLabel: '直接進貨／無下階 BOM',
      selfInbound,
      items: []
    };
  }

  function openEditRowComponentsModal(schedId, rowIdx) {
    if (!S.auth.isAuthorized) return E.showToast('請先登入主控台', 'error');
    const sc = S.schedules && S.schedules[schedId];
    if (!sc) return E.showToast('找不到此筆排程', 'error');

    const baseRows = computeOrderMaterialFifo(sc).map(r => ({
      ...r,
      components: Array.isArray(r.components) ? r.components.map(c => ({ ...c })) : undefined
    }));
    const targetRow = baseRows[rowIdx];
    if (!targetRow) return E.showToast('找不到該筆用料明細', 'error');

    const resolved = resolveComponentsForBreakdownRow(targetRow);
    const initComps = resolved.items.map(c => ({
      itemCode: c.itemCode,
      lotNo: c.lotNo === '待補填實際批號' ? '' : c.lotNo,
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
          <h3 style="margin:0;">🔩 修正成品零組件與進貨資料：${E.escapeHtml(targetRow.itemCode)}</h3>
          <button type="button" class="btn btn-outline btn-sm" id="rc-close-x">✕</button>
        </div>
        <div class="info-callout">
          選擇既有批號時會自動帶出進貨日與來源；若為現行未扣過原料的批號，可勾選下方「儲存時同步扣除零組件庫存」。
        </div>
        <div class="form-row-4">
          <div><label>成品批號</label><input type="text" id="rc-self-lot" class="input" value="${E.escapeHtml(targetRow.lotNo || '')}" /></div>
          <div><label>產出／進貨日</label><input type="text" id="rc-self-date" class="input" value="${E.escapeHtml(targetRow.inDate || '')}" placeholder="YYYY-MM-DD" /></div>
          <div><label>本批用量</label><input type="number" id="rc-self-qty" class="input" min="0.0001" step="0.0001" value="${targetRow.qty}" /></div>
          <div><label>成品來源／備註</label><input type="text" id="rc-self-src" class="input" value="${E.escapeHtml(targetRow.sourceNote || '')}" placeholder="如：現場報工、外購廠商" /></div>
        </div>

        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; margin:12px 0 8px;">
          <strong style="font-size:0.86rem;">組成零組件（零組件型號 / 進貨批號 / 進貨日 / 進貨來源或廠商 / 用量）</strong>
          <div style="display:flex; gap:6px; flex-wrap:wrap;">
            <button type="button" class="btn btn-outline btn-sm" id="btn-rc-from-bom">🧩 依 BOM 帶入</button>
            <button type="button" class="btn btn-outline btn-sm" id="btn-rc-from-wk">🔄 從報工重抓</button>
            <button type="button" class="btn btn-outline btn-sm" id="btn-rc-add">＋ 新增零組件</button>
          </div>
        </div>
        <div id="rc-rows-wrap"></div>

        <div style="margin-top:10px; padding:8px 10px; background:#fef2f2; border:1px solid #fecaca; border-radius:8px;">
          <label style="display:inline-flex; align-items:center; gap:7px; font-size:0.84rem; font-weight:700; color:#991b1b; cursor:pointer; margin:0;">
            <input type="checkbox" id="rc-auto-deduct" />
            儲存後立即補扣未扣帳的零組件即時庫存（同步寫入批號追溯，不增加成品數）
          </label>
        </div>

        <div class="wms-modal-actions" style="justify-content:space-between;">
          <button type="button" class="btn btn-outline btn-sm" id="btn-rc-clear">↺ 清除手動零組件（改回自動追溯）</button>
          <div style="display:flex; gap:8px;">
            <button type="button" class="btn btn-outline" id="rc-cancel">取消</button>
            <button type="button" class="btn btn-primary" id="rc-save">💾 儲存修正</button>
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
        <input type="text" class="input rc-src" value="${E.escapeHtml((c && c.sourceNote) || '')}" placeholder="廠商／庫房檔／來源" />
        <input type="number" class="input rc-qty" min="0.0001" step="0.0001" value="${c ? c.qty : 1}" placeholder="用量" />
        <button type="button" class="btn btn-danger btn-sm rc-del" title="${rowEl._deductedTxId ? '此件已扣帳，刪除後請至流水帳作廢原扣帳單' : '刪除此列'}">✕</button>`;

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
          merged.push({ value: l.lotNo, label: l.lotNo, display: l.lotNo, inDate: l.inDate, badge: `${l.inDate}｜餘${l.qty}`, badgeCls: 'badge-green', searchText: `${l.lotNo} ${l.inDate} ${code}`.toLowerCase() });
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
      if (!bom || !Array.isArray(bom.steps) || !bom.steps.length) {
        return E.showToast(`型號 ${targetRow.itemCode} 尚未建立製程 BOM`, 'error');
      }
      const qBase = E.roundQty(parseNumOrExpr(selfQtyInp.value, targetRow.qty || 1));
      const map = {};
      bom.steps.forEach(st => {
        (st.inputs || []).forEach(inp => {
          if (inp.itemCode && Number(inp.qtyPerUnit) > 0) {
            map[inp.itemCode] = E.roundQty((map[inp.itemCode] || 0) + E.roundQty(qBase * Number(inp.qtyPerUnit)));
          }
        });
      });
      const keys = Object.keys(map);
      if (!keys.length) return E.showToast('此 BOM 沒有設定下階原料', 'error');
      rowsWrap.innerHTML = '';
      keys.forEach(k => appendCompRow({ itemCode: k, lotNo: '', inDate: '', sourceNote: '', qty: map[k] }));
      E.showToast(`已依 BOM 帶入 ${keys.length} 項零組件`, 'success');
    });

    wrap.querySelector('#btn-rc-from-wk').addEventListener('click', () => {
      const probe = { itemCode: targetRow.itemCode, lotNo: selfLotInp.value.trim(), qty: parseNumOrExpr(selfQtyInp.value, targetRow.qty) };
      const res = resolveComponentsForBreakdownRow(probe);
      if (res.mode !== 'WORKLOG' || !res.items.length) {
        return E.showToast(`查無批號「${probe.lotNo}」的生產報工紀錄`, 'error');
      }
      rowsWrap.innerHTML = '';
      res.items.forEach(ci => appendCompRow({
        itemCode: ci.itemCode, lotNo: ci.lotNo,
        inDate: ci.inDate === '--' ? '' : ci.inDate,
        sourceNote: ci.sourceText || '', qty: ci.qty
      }));
      E.showToast(`已從報工紀錄帶入 ${res.items.length} 筆零組件`, 'success');
    });

    const close = () => wrap.remove();
    wrap.querySelector('#rc-close-x').addEventListener('click', close);
    wrap.querySelector('#rc-cancel').addEventListener('click', close);

    wrap.querySelector('#btn-rc-clear').addEventListener('click', async () => {
      if (!confirm('確定清除這筆成品的手動零組件鎖定，改回系統自動追溯？')) return;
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
        E.showToast('已恢復系統自動追溯', 'success');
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
        E.showToast('已儲存零組件與進貨資料修正', 'success');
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
    if (!S.auth.isAuthorized) return E.showToast('請先登入主控台', 'error');
    const sc = S.schedules && S.schedules[schedId];
    if (!sc || needQty <= 0.0001) return false;

    const code = sc.itemCode;
    const plan = [];
    let rem = E.roundQty(needQty);
    const whMap = {};
    const flMap = {};
    getAvailableLotsForItem(code, 'WH').forEach(l => { if (l.qty > 0.0001) whMap[l.lotNo] = l.qty; });
    getAvailableLotsForItem(code, 'FLOOR').forEach(l => { if (l.qty > 0.0001) flMap[l.lotNo] = l.qty; });

    const takeFrom = (loc, lotNo, maxTake) => {
      const m = loc === 'WH' ? whMap : flMap;
      const avail = E.roundQty(m[lotNo] || 0);
      if (avail <= 0.0001 || rem <= 0.0001) return;
      const take = E.roundQty(Math.min(avail, rem, maxTake || rem));
      if (take <= 0.0001) return;
      m[lotNo] = E.roundQty(avail - take);
      rem = E.roundQty(rem - take);
      plan.push({ loc, lotNo, qty: take, isExcel: loc === 'WH' && isWhExcelSyncedLot(code, lotNo) });
    };

    const mb = Array.isArray(sc.materialBreakdown) ? sc.materialBreakdown : [];
    mb.filter(r => r && r.itemCode === code && r.lotNo).forEach(r => {
      takeFrom('WH', r.lotNo, Number(r.qty) || rem);
      takeFrom('FLOOR', r.lotNo, rem);
    });

    Object.keys(whMap).filter(l => !isWhExcelSyncedLot(code, l)).forEach(l => takeFrom('WH', l, rem));
    Object.keys(flMap).forEach(l => takeFrom('FLOOR', l, rem));
    Object.keys(whMap).filter(l => isWhExcelSyncedLot(code, l)).forEach(l => takeFrom('WH', l, rem));

    if (plan.length === 0) {
      E.showToast(`${code} 目前即時庫存已為 0，無需重複補扣`, 'info');
      return false;
    }

    const linesTxt = plan.map(p => `• ${p.loc === 'WH' ? '🏬庫房' : '🏭現場'}｜批號 ${p.lotNo}：-${p.qty}${p.isExcel ? '（⚠️Excel託管批，若Excel未歸零可能重複扣）' : ''}`).join('\n');
    const ok = confirm(`確定為已結案訂單「${getOrderNo(sc)} (${code})」補扣即時庫存？\n\n${linesTxt}${rem > 0.0001 ? `\n\n（註：即時庫存僅餘 ${E.roundQty(needQty - rem)}，其餘 ${rem} 不足將略過）` : ''}`);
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
    if (!S.auth.isAuthorized) return E.showToast('請先登入主控台', 'error');
    const sc = S.schedules && S.schedules[schedId];
    if (!sc) return false;
    if (!confirm(`確定將已結案訂單「${getOrderNo(sc)} (${sc.itemCode})」標記為「免補扣（現貨已由庫房帳或歷史帳處理）」？\n\n（標記後不會扣減目前庫存，也不會再於健檢列為待補扣提醒）`)) return false;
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
      E.showToast(`已標記免補扣：${getOrderNo(sc)} (${sc.itemCode})`, 'success');
      if (reopenModal) openOrderDetailModal(schedId);
      return true;
    } catch (err) {
      E.showToast('操作失敗：' + err.message, 'error');
      return false;
    }
  }

  async function handleDeductComponentsStock(schedId, rowIdx, reopenModal = true, overrideBreakdown = null) {
    if (!S.auth.isAuthorized) return E.showToast('請先登入主控台', 'error');
    const sc = S.schedules && S.schedules[schedId];
    const srcMb = Array.isArray(overrideBreakdown) ? overrideBreakdown : (sc && sc.materialBreakdown);
    if (!sc || !Array.isArray(srcMb) || !srcMb[rowIdx]) {
      return E.showToast('找不到此筆零組件資料', 'error');
    }

    const baseRows = srcMb.map(r => ({
      ...r,
      components: Array.isArray(r.components) ? r.components.map(c => ({ ...c })) : undefined
    }));
    const targetRow = baseRows[rowIdx];
    const comps = Array.isArray(targetRow.components) ? targetRow.components : [];
    const pendingIdx = [];
    comps.forEach((c, i) => {
      if (c && c.itemCode && Number(c.qty) > 0.0001 && !isComponentDeductedActive(c)) pendingIdx.push(i);
    });

    if (pendingIdx.length === 0) {
      E.showToast('這批零組件皆已完成庫存扣帳，無需重複扣除', 'info');
      return false;
    }

    const plan = [];
    const transfersNeeded = [];
    pendingIdx.forEach(i => {
      const c = comps[i];
      const code = String(c.itemCode).trim();
      const lot = String(c.lotNo || 'UNASSIGNED').trim() || 'UNASSIGNED';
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
      `確定將「${targetRow.itemCode}（批號 ${targetRow.lotNo}）」以下 ${plan.length} 件零組件從即時庫存扣除，並寫入批號追溯？\n\n` +
      `${summaryLines}\n\n` +
      `（註：只會扣除上述零組件庫存並連結追溯，不會重複增加 ${targetRow.itemCode} 成品數；日後可於流水帳作廢還原）`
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
      lotNo: targetRow.lotNo || 'UNASSIGNED',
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
      E.showToast(`已完成 ${plan.length} 件零組件扣帳，即時庫存與批號追溯已同步更新`, 'success');
      if (reopenModal) openOrderDetailModal(schedId, `${schedId}__${rowIdx}`);
      return true;
    } catch (err) {
      E.showToast('零組件扣帳失敗：' + err.message, 'error');
      return false;
    }
  }

  let isMutatingTrace = false;

  function enhanceTracePanelWithOrderHistory() {
    const outEl = document.getElementById('trace-output');
    const inpEl = document.getElementById('trace-lot-input');
    if (!outEl || !inpEl || isMutatingTrace) return;
    const lotKw = inpEl.value.trim();
    if (!lotKw || outEl.querySelector('.empty-state')) return;

    isMutatingTrace = true;
    if (CState.traceObserver && outEl) CState.traceObserver.observe(outEl, { childList: true });
    try {
      outEl.querySelectorAll('.wms-trace-order-card').forEach(el => el.remove());

      const lotLow = lotKw.toLowerCase();
      const allocMap = computeGlobalOrderMaterialAllocations();
      const hits = [];

      Object.values(S.schedules || {}).forEach(sc => {
        if (!sc) return;
        const info = getScheduleLightInfo(sc, allocMap);
        const isClosed = info.light === 'CLOSED';
        const pack = getOrderMaterialPack(sc, allocMap);
        (pack.rows || []).forEach(r => {
          if (!r) return;
          if (String(r.lotNo || '').trim().toLowerCase() === lotLow) {
            const hasOut = Object.values(S.transactions || {}).some(tx =>
              tx && tx.status === 'ACTIVE' && tx.txType === 'OUTBOUND' && tx.schedId === sc.schedId
            );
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

      if (hits.length === 0) return;

      const shippedQtySum = E.roundQty(hits.filter(h => h.isClosed).reduce((acc, h) => acc + h.qty, 0));
      const openQtySum = E.roundQty(hits.filter(h => !h.isClosed).reduce((acc, h) => acc + h.qty, 0));

      if (shippedQtySum > 0) {
        const alertEl = document.createElement('div');
        alertEl.className = 'warn-callout wms-trace-order-card';
        alertEl.style.marginBottom = '10px';
        alertEl.innerHTML = `🚨 <strong>訂單與零組件追溯發現已流出廠外</strong>：此批號已隨已結案訂單出貨 <strong>${shippedQtySum}</strong>${openQtySum > 0 ? `（另有 <strong>${openQtySum}</strong> 已預配至待出貨訂單）` : ''}，請查看下方流向清單。`;
        outEl.insertBefore(alertEl, outEl.firstChild);
      }

      const card = document.createElement('div');
      card.className = 'card wms-trace-order-card';
      card.style.marginTop = '12px';
      card.style.borderLeft = shippedQtySum > 0 ? '4px solid #dc2626' : '4px solid #2563eb';
      card.innerHTML = `
        <h4 style="margin:0 0 8px;">📦 關聯訂單與成品零組件流向（共 ${hits.length} 筆）</h4>
        <div class="table-wrap">
          <table class="data-table" style="font-size:0.84rem;">
            <thead>
              <tr><th>訂單狀態</th><th>出貨日</th><th>PO#LINE / INVOICE</th><th>流向說明</th><th class="num">用量</th><th>扣帳狀態</th><th></th></tr>
            </thead>
            <tbody>
              ${hits.map(h => {
                const lineTag = h.sc.poLine ? `#${h.sc.poLine}` : '';
                const flowTxt = h.mode === 'COMPONENT'
                  ? `<strong>${E.escapeHtml(h.usedItem)}</strong> ➔ 組成成品 <strong>${E.escapeHtml(h.parentItem)}</strong>（批號 <code>${E.escapeHtml(h.parentLot)}</code>）`
                  : `直接出貨成品 <strong>${E.escapeHtml(h.usedItem)}</strong>`;
                return `
                  <tr>
                    <td>${h.isClosed ? '<span class="badge badge-red">✅ 已出貨流出</span>' : '<span class="badge badge-yellow">📌 待出貨預配</span>'}</td>
                    <td><strong>${E.escapeHtml(h.sc.dueDate || '待排期')}</strong></td>
                    <td><strong>${E.escapeHtml(getOrderNo(h.sc) + lineTag)}</strong>${h.sc.invoiceNo ? ` <span class="badge badge-blue">${E.escapeHtml(h.sc.invoiceNo)}</span>` : ''}</td>
                    <td>${flowTxt}</td>
                    <td class="num"><strong>${h.qty}</strong></td>
                    <td>${h.deducted ? '<span class="badge badge-green">已扣即時庫存</span>' : '<span class="badge badge-raw">尚未扣庫存</span>'}</td>
                    <td><button type="button" class="btn btn-outline btn-sm" data-tr-open-sc="${E.escapeHtml(h.sc.schedId)}">🔍 開啟訂單</button></td>
                  </tr>`;
              }).join('')}
            </tbody>
          </table>
        </div>`;

      card.querySelectorAll('[data-tr-open-sc]').forEach(btn => {
        btn.addEventListener('click', () => openOrderDetailModal(btn.dataset.trOpenSc));
      });
      outEl.appendChild(card);
    } finally {
      isMutatingTrace = false;
      if (CState.traceObserver && outEl) CState.traceObserver.observe(outEl, { childList: true });
    }
  }

  function startTraceObserver() {
    const outEl = document.getElementById('trace-output');
    if (!outEl || CState.traceObserver) return;
    CState.traceObserver = new MutationObserver(() => {
      if (!isMutatingTrace) enhanceTracePanelWithOrderHistory();
    });
    CState.traceObserver.observe(outEl, { childList: true });
  }

  function openOrderDetailModal(schedId, autoExpandKey = '') {
    const targetSc = S.schedules && S.schedules[schedId];
    if (!targetSc) return E.showToast('找不到此筆排程資料', 'error');

    const allocMap = computeGlobalOrderMaterialAllocations();
    const orderNo = getOrderNo(targetSc);
    const sameOrderLines = Object.values(S.schedules || {})
      .filter(s => s && getOrderNo(s) === orderNo)
      .sort((a, b) => (Number(a.lineNo || a.poLine || 99) - Number(b.lineNo || b.poLine || 99)) || String(a.dueDate || '').localeCompare(String(b.dueDate || '')));

    const isAdmin = S.auth.isAuthorized && S.auth.role === 'admin';
    const lightBadgeMap = {
      GREEN: `<span class="badge badge-green">🟢 足夠</span>`,
      YELLOW: `<span class="badge badge-yellow">🟡 風險</span>`,
      RED: `<span class="badge badge-red">🔴 不足</span>`,
      ISSUE: `<span class="badge badge-red">⚠️ 異常</span>`,
      CLOSED: `<span class="badge badge-raw">✅ 已出貨</span>`
    };

    const linesHtml = sameOrderLines.map((sc, idx) => {
      const info = getScheduleLightInfo(sc, allocMap);
      const pack = getOrderMaterialPack(sc, allocMap);
      const it = S.items && S.items[sc.itemCode];
      const wh = E.roundQty((S.computed.whStock && S.computed.whStock[sc.itemCode]) || 0);
      const fl = E.roundQty((S.computed.stock && S.computed.stock[sc.itemCode]) || 0);
      const tot = E.roundQty(wh + fl);
      const qty = E.roundQty(Number(sc.qty) || 0);
      const shipped = E.roundQty(Number(sc.shippedQty) || 0);
      const rem = E.roundQty(Math.max(0, qty - shipped));
      const pct = qty > 0 ? Math.min(100, Math.round((shipped / qty) * 100)) : 0;
      const toWh = getScheduleDeliveredToWhQty(sc.schedId);
      const linkedOutQty = E.roundQty(
        Object.values(S.transactions || {})
          .filter(tx => tx && tx.status === 'ACTIVE' && tx.txType === 'OUTBOUND' && tx.schedId === sc.schedId)
          .reduce((acc, tx) => acc + (Number(tx.goodQty) || 0), 0)
      );
      const unDeductedQty = E.roundQty(Math.max(0, qty - linkedOutQty));
      const showBackfillBtn = S.auth.isAuthorized && info.light === 'CLOSED' && !sc.deductExempt && unDeductedQty > 0.0001 && tot > 0.0001 && sc.source !== 'HIST_MANUAL' && sc.closeType !== 'OPOR_CANCELLED';
      const rows = pack.rows || [];
      const modeTag = sc.manualOverride ? '手動鎖定' : (info.light === 'CLOSED' ? '歷史紀錄' : '全域跨單 FIFO');

      let explainTxt = '';
      if (info.light === 'CLOSED') {
        explainTxt = pack.isClosedNoSnap
          ? '此歷史單據結案時尚無自動鎖存用料快照，若需補登可由右側「✏️ 修正用料批號」補記。'
          : `此訂單已出貨結案（${sc.closedReason || '已歸檔留存雲端'}），點擊下方任一產品列可展開查看零組件與進貨資料。`;
      } else if (sc.manualOverride) {
        explainTxt = '此單據已手動鎖定用料批號；點擊下方任一產品列可展開查看或修正下階零組件與進貨資料。';
      } else if (pack.fgUsed > 0 && pack.needProduce > 0) {
        explainTxt = `已先扣除現有成品 <strong>${pack.fgUsed}</strong> 顆，以下原料僅展開剩餘需生產 <strong>${pack.needProduce}</strong> 顆（點成品列可查看其零組件與進貨來源）。`;
      } else if (pack.fgUsed > 0 && pack.needProduce <= 0) {
        explainTxt = `現有成品現貨已全數滿足本批 <strong>${pack.fgUsed}</strong> 顆出貨需求（點下方成品列可展開零組件與進貨資料）。`;
      } else {
        explainTxt = `依出貨日順序與跨單剩餘批號展開 <strong>${rem}</strong> 顆用料（點擊任一列可查看進貨來源或零組件）。`;
      }

      const matRowsHtml = rows.length === 0
        ? `<tr><td colspan="4" class="muted" style="text-align:center;">尚無用料批號明細</td></tr>`
        : rows.map((r, rIdx) => {
            const isFg = r.role === 'FG_STOCK';
            const isShort = r.role === 'SHORTAGE' || r.lotNo === '待補進貨批號';
            const trCls = isFg ? 'row-fg' : (isShort ? 'row-shortage' : '');
            const expKey = `${sc.schedId}__${rIdx}`;
            const isOpen = autoExpandKey === expKey;
            const compRes = resolveComponentsForBreakdownRow(r);
            const hasCompCount = compRes.items.length;
            const undeductedComps = (compRes.mode === 'MANUAL' && Array.isArray(r.components))
              ? r.components.filter(c => c && c.itemCode && Number(c.qty) > 0.0001 && !isComponentDeductedActive(c))
              : [];
            const allCompsDeducted = compRes.mode === 'MANUAL' && Array.isArray(r.components) && r.components.length > 0 && undeductedComps.length === 0;

            const tag = isFg ? `<span class="badge badge-green" style="margin-left:4px;">成品現貨</span>`
              : (r.role === 'SEMI_STOCK' ? `<span class="badge badge-blue" style="margin-left:4px;">半成品現貨</span>`
              : (isShort ? `<span class="badge badge-red" style="margin-left:4px;">缺料待補</span>` : ''));
            const compHintBadge = hasCompCount > 0
              ? `<span class="badge badge-blue" style="margin-left:4px;">🔩 ${hasCompCount}件零組件</span>`
              : (compRes.selfInbound ? `<span class="badge badge-raw" style="margin-left:4px;">📄 進貨資料</span>` : '');

            const selfSrcLine = r.sourceNote
              ? `<strong>本項來源：</strong>${E.escapeHtml(r.sourceNote)}`
              : (compRes.selfInbound
                ? `<strong>本項入庫來源：</strong>${E.escapeHtml(compRes.selfInbound.typeLabel)} ｜ ${E.escapeHtml(compRes.selfInbound.inDate)} ｜ ${E.escapeHtml(compRes.selfInbound.sourceText)}${compRes.selfInbound.qty > 0 ? `（入庫數 ${compRes.selfInbound.qty}）` : ''}${compRes.selfInbound.txIds.length ? ` ｜ 單號 <code>${E.escapeHtml(compRes.selfInbound.txIds[0])}</code>` : ''}`
                : `<strong>本項入庫來源：</strong>查無對應入庫／報工流水帳（如為舊歷史資料，可按右側「✏️ 修改」直接補填）`);

            const compSubHtml = compRes.items.length === 0
              ? `<div class="muted" style="font-size:0.8rem;">此品項無下階 BOM 或尚無零組件明細；如需補記它由哪些零件組成，請點右側「✏️ 修改零組件／進貨資料」。</div>`
              : `
                <table class="comp-sub-table">
                  <thead>
                    <tr>
                      <th>組成零組件</th>
                      <th>使用進貨批號</th>
                      <th>進貨日</th>
                      <th>進貨資料位置／來源</th>
                      <th class="num">用量</th>
                      <th></th>
                    </tr>
                  </thead>
                  <tbody>
                    ${compRes.items.map(ci => `
                      <tr>
                        <td><strong>${E.escapeHtml(ci.itemCode)}</strong>${formatItemSpecHtml(S.items && S.items[ci.itemCode])}${ci.subHint ? `<div class="muted" style="font-size:0.72rem;">└ ${E.escapeHtml(ci.subHint)}</div>` : ''}</td>
                        <td><code>${E.escapeHtml(ci.lotNo || '--')}</code>${ci.deductedTxId ? `<div><span class="badge badge-green" style="font-size:0.68rem;">已扣帳</span></div>` : ''}</td>
                        <td style="white-space:nowrap;">${E.escapeHtml(ci.inDate || '--')}</td>
                        <td>${E.escapeHtml(ci.sourceText || '--')}${ci.txIds && ci.txIds.length ? `<div class="muted" style="font-size:0.72rem;">單號：${E.escapeHtml(ci.txIds.join(', '))}</div>` : ''}</td>
                        <td class="num"><strong>${ci.qty}</strong></td>
                        <td>${ci.lotNo && ci.lotNo !== '--' && ci.lotNo !== '待補填實際批號' ? `<button type="button" class="btn btn-outline btn-sm" data-trace-lot="${E.escapeHtml(ci.lotNo)}" title="跳轉批號追溯頁">🔍</button>` : ''}</td>
                      </tr>`).join('')}
                  </tbody>
                </table>`;

            return `
              <tr class="${trCls} mat-row-clickable" data-exp-toggle="${E.escapeHtml(expKey)}" title="點擊展開／收合零組件與進貨資料">
                <td><span class="mat-exp-arrow">${isOpen ? '▼' : '▶'}</span><strong>${E.escapeHtml(r.itemCode)}</strong>${tag}${compHintBadge}</td>
                <td>${E.escapeHtml(r.lotNo || '--')}</td>
                <td>${E.escapeHtml(r.inDate || '--')}</td>
                <td><strong>${r.qty}</strong></td>
              </tr>
              <tr class="comp-drawer-row ${isOpen ? '' : 'hidden'}" data-exp-panel="${E.escapeHtml(expKey)}">
                <td colspan="4">
                  <div class="comp-drawer-box">
                    <div class="comp-drawer-head">
                      <div>
                        <strong>🔩 ${E.escapeHtml(r.itemCode)}（批號 ${E.escapeHtml(r.lotNo || '--')}）零組件與進貨追溯</strong>
                        <span class="badge badge-blue" style="margin-left:4px;">${E.escapeHtml(compRes.modeLabel)}</span>
                      </div>
                      <div style="display:flex; gap:6px; flex-wrap:wrap; align-items:center;">
                        ${S.auth.isAuthorized && undeductedComps.length > 0 ? `<button type="button" class="btn btn-danger btn-sm" data-deduct-comp-sid="${E.escapeHtml(sc.schedId)}" data-deduct-comp-idx="${rIdx}">📉 補扣零組件庫存(${undeductedComps.length}件)</button>` : ''}
                        ${allCompsDeducted ? `<span class="badge badge-green">✅ 零組件已扣庫存</span>` : ''}
                        ${S.auth.isAuthorized ? `<button type="button" class="btn btn-outline btn-sm" data-edit-comp-sid="${E.escapeHtml(sc.schedId)}" data-edit-comp-idx="${rIdx}">✏️ 修改零組件／進貨資料</button>` : ''}
                      </div>
                    </div>
                    <div class="comp-self-meta">${selfSrcLine}</div>
                    ${compSubHtml}
                  </div>
                </td>
              </tr>`;
          }).join('');

      return `
        <div class="order-line-item-card light-${info.light}">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px; flex-wrap:wrap;">
            <div>
              <span class="badge badge-blue">L${E.escapeHtml(sc.poLine || sc.lineNo || (idx + 1))}</span>
              <strong style="font-size:1.02rem; margin-left:4px;">${E.escapeHtml(sc.itemCode)}</strong>
              ${sc.invoiceNo ? `<span class="badge badge-raw" style="margin-left:4px;">INV:${E.escapeHtml(sc.invoiceNo)}</span>` : ''}
              <span class="muted" style="font-size:0.82rem; margin-left:6px;">出貨日:${E.escapeHtml(sc.dueDate || '待排期')}</span>
              ${formatItemSpecHtml(it || { drawingNo: sc.drawingNo, partNo: sc.partNo })}
            </div>
            <div style="display:flex; gap:6px; align-items:center; flex-wrap:wrap;">
              ${info.light === 'RED' ? `<span class="badge badge-red">🔴 ${E.escapeHtml(info.label)}</span>` : (lightBadgeMap[info.light] || '')}
              ${S.auth.isAuthorized && info.light !== 'CLOSED' ? `<button type="button" class="btn btn-outline btn-sm" data-od-issue="${E.escapeHtml(sc.schedId)}">${sc.issueFlag ? '✅ 解除異常' : '⚠️ 有問題'}</button>` : ''}
              ${showBackfillBtn ? `<button type="button" class="btn btn-danger btn-sm" data-od-deduct="${E.escapeHtml(sc.schedId)}" data-od-deduct-qty="${unDeductedQty}">🚚 補扣庫存(${unDeductedQty})</button>` : ''}
              ${showBackfillBtn && isAdmin ? `<button type="button" class="btn btn-outline btn-sm" data-od-exempt="${E.escapeHtml(sc.schedId)}" title="若已由庫房帳清掉，點此免扣">📌 免扣</button>` : ''}
            </div>
          </div>

          <div style="display:flex; justify-content:space-between; font-size:0.84rem; margin-top:8px; flex-wrap:wrap; gap:6px;">
            <span>已出 <strong>${shipped}</strong> / 本批 <strong>${qty}</strong>${sc.poQty ? `（訂單總數 ${sc.poQty}）` : ''} ｜ 交庫房：<strong>${toWh}</strong></span>
            <span>${info.light === 'CLOSED' ? '已完成出貨 (100%)' : `欠 <strong>${rem}</strong> (${pct}%)`}</span>
          </div>
          <div class="prog-track"><div class="prog-fill" style="width:${info.light === 'CLOSED' ? 100 : pct}%;"></div></div>

          <div class="detail-stat-grid">
            <div class="detail-stat-box"><div class="lbl">🏬 庫房現貨</div><div class="val">${wh}</div></div>
            <div class="detail-stat-box"><div class="lbl">🏭 現場現貨</div><div class="val">${fl}</div></div>
            <div class="detail-stat-box"><div class="lbl">📊 全廠合計</div><div class="val">${tot}</div></div>
          </div>

          ${info.shortageText ? `<div class="${info.light === 'YELLOW' ? 'yellow-callout' : 'warn-callout'}">⚠️ ${info.light === 'ISSUE' ? '異常原因：' : '缺料／風險明細：'}<strong>${E.escapeHtml(info.shortageText)}</strong></div>` : ''}

          <div class="mat-trace-box">
            <div class="mat-trace-head">
              <div><strong>🧾 本批用料與進貨批號</strong> <span class="badge badge-blue">${modeTag}</span> <span class="muted" style="font-size:0.75rem;">（點任一列展開零組件）</span></div>
              ${S.auth.isAuthorized ? `<button type="button" class="btn btn-outline btn-sm" data-od-mat="${E.escapeHtml(sc.schedId)}">✏️ 修正用料批號</button>` : ''}
            </div>
            <div class="mat-trace-sub">${explainTxt}</div>
            <table class="mat-trace-table">
              <thead><tr><th>料號／原料（點擊展開）</th><th>進貨批號</th><th>進貨日</th><th>用量</th></tr></thead>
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
          <div>
            <h3 style="margin:0;">📋 訂單狀況：${E.escapeHtml(orderNo)}</h3>
            <div class="muted" style="font-size:0.84rem; margin-top:4px;">
              接單日：${E.escapeHtml(targetSc.orderDate || '--')} ｜ 共 ${sameOrderLines.length} 筆分批 ｜ P${E.escapeHtml(targetSc.priority || 1)}
              ${targetSc.note ? `<div style="margin-top:2px;">${E.escapeHtml(targetSc.note)}</div>` : ''}
            </div>
          </div>
          <button type="button" class="btn btn-outline btn-sm" id="od-close-x">✕</button>
        </div>
        <div style="margin-top:12px;">${linesHtml}</div>
        <div class="wms-modal-actions">
          ${isAdmin ? `<button type="button" class="btn btn-primary" id="od-edit-order">✏️ 修改訂單</button>` : ''}
          <button type="button" class="btn btn-outline" id="od-close">關閉</button>
        </div>
      </div>`;

    document.body.appendChild(wrap);
    const close = () => wrap.remove();
    wrap.querySelector('#od-close-x').addEventListener('click', close);
    wrap.querySelector('#od-close').addEventListener('click', close);
    wrap.addEventListener('click', e => { if (e.target === wrap) close(); });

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

    wrap.querySelectorAll('[data-edit-comp-sid]').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        close();
        openEditRowComponentsModal(btn.dataset.editCompSid, Number(btn.dataset.editCompIdx));
      });
    });

    wrap.querySelectorAll('[data-deduct-comp-sid]').forEach(btn => {
      btn.addEventListener('click', async e => {
        e.stopPropagation();
        close();
        await handleDeductComponentsStock(btn.dataset.deductCompSid, Number(btn.dataset.deductCompIdx), true);
      });
    });

    wrap.querySelectorAll('[data-trace-lot]').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        const lot = btn.dataset.traceLot;
        close();
        switchTabSafe('trace');
        const inp = document.getElementById('trace-lot-input');
        const runBtn = document.getElementById('btn-run-trace');
        if (inp) inp.value = lot;
        if (runBtn) runBtn.click();
      });
    });

    const editBtn = wrap.querySelector('#od-edit-order');
    if (editBtn) editBtn.addEventListener('click', () => { close(); openEditOrderModal(orderNo); });

    wrap.querySelectorAll('[data-od-mat]').forEach(btn => {
      btn.addEventListener('click', () => { close(); openEditMaterialBreakdownModal(btn.dataset.odMat); });
    });
    wrap.querySelectorAll('[data-od-issue]').forEach(btn => {
      btn.addEventListener('click', async () => {
        close();
        await handleReportOrResolveIssue(btn.dataset.odIssue);
      });
    });
    wrap.querySelectorAll('[data-od-deduct]').forEach(btn => {
      btn.addEventListener('click', async () => {
        close();
        await handleBackfillDeductClosedSchedule(btn.dataset.odDeduct, Number(btn.dataset.odDeductQty) || 0, true);
      });
    });
    wrap.querySelectorAll('[data-od-exempt]').forEach(btn => {
      btn.addEventListener('click', async () => {
        close();
        await handleMarkScheduleDeductExempt(btn.dataset.odExempt, true);
      });
    });
  }

  /* ==================== 4. 現場登錄（進貨 / 調撥 / 報工 / 出貨 / 獨立報廢 / 盤點＋負批號防呆） ==================== */
  function updateWhExcelManagedWarning(warnEl, locVal, itemCode) {
    if (!warnEl) return;
    if (locVal !== 'WH') {
      warnEl.classList.add('hidden');
      return;
    }
    const managed = isWhExcelManagedItem(itemCode);
    if (managed) {
      warnEl.className = 'warn-callout';
      warnEl.innerHTML = `🚨 <strong>此型號（${E.escapeHtml(itemCode)}）已由 NAS「TB庫房帳」每日自動同步託管</strong>：建議直接修改 NAS 庫房 Excel 扣帳（或改選「🏭 現場帳」），避免與排程重複扣帳！`;
    } else {
      warnEl.className = 'yellow-callout';
      warnEl.innerHTML = `⚠️ <strong>庫房同步提醒</strong>：若此型號已接上 NAS「TB庫房帳」自動同步，請直接改 NAS 庫房 Excel，避免與網頁重複扣帳。`;
    }
  }

  function renderFieldPanel() {
    const mount = document.getElementById('console-field-mount');
    if (!mount) return;
    if (!S.auth.isAuthorized) {
      mount.innerHTML = `<div class="empty-state">請先登入主控台帳號後再操作現場登錄。</div>`;
      return;
    }

    const modes = [
      { id: 'INBOUND', ico: '📥', label: '進貨入庫' },
      { id: 'TRANSFER', ico: '🔄', label: '庫房/現場調撥' },
      { id: 'WORKLOG', ico: '⚙️', label: '生產報工' },
      { id: 'OUTBOUND', ico: '🚚', label: '出貨扣帳' },
      { id: 'SCRAP', ico: '🗑️', label: '報廢' },
      { id: 'ADJUST', ico: '⚖️', label: '盤點調整' }
    ];

    const replaceBanner = CState.replacesTxId ? `
      <div class="replace-banner">
        <div><strong>🔁 更正重開模式</strong>：已自動帶入原單 <code>${E.escapeHtml(CState.replacesTxId)}</code> 欄位，修正後送出即可關聯取代</div>
        <button type="button" class="btn btn-outline btn-sm" id="btn-cancel-replace">取消關聯</button>
      </div>` : '';

    mount.innerHTML = `
      <div class="panel-header">
        <h2>⚡ 現場作業登錄</h2>
        <div class="panel-actions">
          <button type="button" class="btn btn-outline btn-sm" id="btn-field-excel">📥 Excel 批次導入出貨</button>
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
              <option value="WH" ${initLoc === 'WH' ? 'selected' : ''}>🏬 庫房帳（預設）</option>
              <option value="FLOOR" ${initLoc === 'FLOOR' ? 'selected' : ''}>🏭 現場帳（直接進現場）</option>
            </select>
          </div>
        </div>
        <div class="form-row">
          <label>進貨料號／型號</label>
          <select id="fi-item" class="input" required>${buildItemOptionsHtml(null, initItem, 'DUAL')}</select>
        </div>
        <div class="form-row-2">
          <div><label>進貨批號 / 送貨單號</label><div id="fi-lot-slot"></div></div>
          <div><label>良品數量（支援算式如 9*10）</label><input type="number" id="fi-qty" class="input" min="0.0001" step="0.0001" value="${initQty}" required /></div>
        </div>
        <div class="form-row-2">
          <div><label>廠商 / 來源（選填）</label><input type="text" id="fi-supplier" class="input" placeholder="如：訓豐、金展..." /></div>
          <div><label>備註（選填）</label><input type="text" id="fi-note" class="input" placeholder="選填" /></div>
        </div>
        <button type="submit" class="btn btn-primary btn-block">✅ 確認進貨入庫</button>
      </form>`;

    const itemSel = card.querySelector('#fi-item');
    const locSel = card.querySelector('#fi-loc');
    const lotCombo = mountSearchCombo(card.querySelector('#fi-lot-slot'), {
      allowCustom: true, required: true, value: initLot, placeholder: '輸入送貨單號或選擇既有批號',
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
      if (!itemCode || !lotNo || qty <= 0) return E.showToast('請完整填寫型號、批號與正數數量', 'error');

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
            <strong>🏬 庫房 ➔ 🏭 現場領料</strong>
            <span>從庫房領出至現場備用或加工</span>
          </button>
          <button type="button" class="dir-card-btn ${dir === 'FLOOR_TO_WH' ? 'active' : ''}" data-tdir="FLOOR_TO_WH">
            <strong>🏭 現場 ➔ 🏬 成品交庫房</strong>
            <span>現場完工後移交庫房等待出貨</span>
          </button>
        </div>
        <div class="form-row-2">
          <div><label>調撥日期</label><input type="date" id="ft-date" class="input" value="${E.escapeHtml(initDate)}" required /></div>
          <div>
            <label>關聯排程（交庫房選填）</label>
            <select id="ft-sched" class="input">
              <option value="">-- 不綁定訂單（一般調撥／備庫） --</option>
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
            <div class="qty-label-row"><label>調撥數量</label><button type="button" class="qty-fill-btn" id="btn-ft-fill-all">帶入該批全部</button></div>
            <input type="number" id="ft-qty" class="input" min="0.0001" step="0.0001" value="${initQty}" required />
          </div>
        </div>
        <div class="form-row"><label>備註（選填）</label><input type="text" id="ft-note" class="input" placeholder="選填" /></div>
        <button type="submit" class="btn btn-primary btn-block">🔄 確認調撥</button>
      </form>`;

    const itemSel = card.querySelector('#ft-item');
    const schedSel = card.querySelector('#ft-sched');
    const qtyInp = card.querySelector('#ft-qty');
    const getSourceLoc = () => dir === 'WH_TO_FLOOR' ? 'WH' : 'FLOOR';

    const lotCombo = mountSearchCombo(card.querySelector('#ft-lot-slot'), {
      allowCustom: true, required: true, value: (draft && draft.lotNo) || '', placeholder: '選擇來源批號',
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
      else E.showToast('該批號目前來源庫別無正餘量', 'error');
    });

    card.querySelector('#form-transfer').addEventListener('submit', async e => {
      e.preventDefault();
      if (!resolveAllCalcInputs(card)) return;
      const itemCode = itemSel.value, lotNo = lotCombo.getValue();
      const qty = E.roundQty(parseNumOrExpr(qtyInp.value, 0));
      if (!itemCode || !lotNo || qty <= 0) return E.showToast('請填妥型號、批號與數量', 'error');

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
      card.innerHTML = `<div class="empty-state">尚未建立任何製程 BOM，請先至「🧩 製程 BOM」建立配方後即可進行生產報工。</div>`;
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
        <h3 style="margin-top:0;">⚙️ 生產報工（自動扣料＋批號下拉挑選與負批號防呆）</h3>
        <div class="form-row-2">
          <div><label>報工日期</label><input type="date" id="fw-date" class="input" value="${E.escapeHtml(initDate)}" required /></div>
          <div>
            <label>生產目標品項（已建 BOM）</label>
            <select id="fw-item" class="input" required>
              ${bomItems.map(c => `<option value="${E.escapeHtml(c)}" ${c === initTarget ? 'selected' : ''}>${E.escapeHtml(c)}${S.items[c] && S.items[c].name && S.items[c].name !== c ? ' — ' + E.escapeHtml(S.items[c].name) : ''}</option>`).join('')}
            </select>
          </div>
        </div>
        <div class="form-row-2">
          <div><label>製程站別</label><select id="fw-step" class="input" data-no-search="1"></select></div>
          <div>
            <label>完工去向（末站生效）</label>
            <select id="fw-dest" class="input" data-no-search="1">
              <option value="FLOOR" ${initDest === 'FLOOR' ? 'selected' : ''}>🏭 留在現場帳</option>
              <option value="WH" ${initDest === 'WH' ? 'selected' : ''}>🏬 直接入庫房帳</option>
            </select>
          </div>
        </div>
        <div class="form-row-2">
          <div><label>產出批號</label><input type="text" id="fw-lot" class="input" value="${E.escapeHtml(initLot)}" required /></div>
          <div>
            <label>關聯排程（選填）</label>
            <select id="fw-sched" class="input">
              <option value="">-- 不綁定訂單 --</option>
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
        <button type="submit" class="btn btn-primary btn-block">⚙️ 送出報工並扣料</button>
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
        allowCustom: true, value: initLotVal, placeholder: '選擇或輸入原料批號',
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
        matArea.innerHTML = `<div class="info-callout">此站別無需額外領用底層原料（僅推進站間 WIP）。</div>`;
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
            <button type="button" class="btn btn-outline btn-sm btn-fw-add-split">＋ 新增分攤批號</button>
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
      if (goodQty + scrapQty + reworkQty <= 0) return E.showToast('良品、報廢或重工總數需大於 0', 'error');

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
        <h3 style="margin-top:0;">🚚 出貨扣帳（自動更新排程＋結案鎖存用料快照）</h3>
        <div class="form-row-2">
          <div><label>出貨日期</label><input type="date" id="fo-date" class="input" value="${E.escapeHtml(initDate)}" required /></div>
          <div>
            <label>出貨扣帳庫別</label>
            <select id="fo-loc" class="input" data-no-search="1">
              <option value="WH" ${initLoc === 'WH' ? 'selected' : ''}>🏬 庫房帳（預設）</option>
              <option value="FLOOR" ${initLoc === 'FLOOR' ? 'selected' : ''}>🏭 現場帳</option>
            </select>
          </div>
        </div>
        <div id="fo-wh-warn" class="hidden"></div>
        <div class="form-row">
          <label>綁定出貨排程（選填，選擇後自動帶入型號與欠數）</label>
          <select id="fo-sched" class="input">
            <option value="">-- 不綁定排程（一般單筆出貨） --</option>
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
        <button type="submit" class="btn btn-success btn-block">🚚 確認出貨並扣帳</button>
      </form>`;

    const locSel = card.querySelector('#fo-loc');
    const whWarn = card.querySelector('#fo-wh-warn');
    const schedSel = card.querySelector('#fo-sched');
    const itemSel = card.querySelector('#fo-item');
    const qtyInp = card.querySelector('#fo-qty');
    const invInp = card.querySelector('#fo-inv');

    const lotCombo = mountSearchCombo(card.querySelector('#fo-lot-slot'), {
      allowCustom: true, required: true, value: (draft && draft.lotNo) || '', placeholder: '選擇出貨批號',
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
      if (!itemCode || !lotNo || qty <= 0) return E.showToast('請填妥型號、批號與數量', 'error');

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
            const pack = getOrderMaterialPack(sc, computeGlobalOrderMaterialAllocations());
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
        <h3 style="margin-top:0; color:#991b1b;">🗑️ 報廢登記（輸入正數自動扣帳，並計入報廢統計）</h3>
        <div class="form-row-2">
          <div><label>報廢日期</label><input type="date" id="fs-date" class="input" value="${E.escapeHtml(initDate)}" required /></div>
          <div>
            <label>報廢庫別</label>
            <select id="fs-loc" class="input" data-no-search="1">
              <option value="FLOOR" ${initLoc === 'FLOOR' ? 'selected' : ''}>🏭 現場帳（預設）</option>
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
              <label>報廢數量（填正數，支援算式）</label>
              <button type="button" class="qty-fill-btn" id="btn-fs-fill-all">帶入該批全部</button>
            </div>
            <input type="number" id="fs-qty" class="input" min="0.0001" step="0.0001" value="${initQty}" required />
          </div>
        </div>
        <div class="form-row">
          <label>報廢原因（必填，可點下方快捷標籤）</label>
          <div class="reason-chip-bar">
            ${quickReasons.map(r => `<button type="button" class="reason-chip" data-rchip="${E.escapeHtml(r)}">${E.escapeHtml(r)}</button>`).join('')}
          </div>
          <input type="text" id="fs-reason" class="input" value="${E.escapeHtml(initReason)}" placeholder="如：外觀刮傷、加工做壞、品檢剔除..." required />
        </div>
        <button type="submit" class="btn btn-danger btn-block">🗑️ 確認登記報廢並扣帳</button>
      </form>`;

    const locSel = card.querySelector('#fs-loc');
    const whWarn = card.querySelector('#fs-wh-warn');
    const itemSel = card.querySelector('#fs-item');
    const qtyInp = card.querySelector('#fs-qty');
    const reasonInp = card.querySelector('#fs-reason');

    const lotCombo = mountSearchCombo(card.querySelector('#fs-lot-slot'), {
      allowCustom: true, required: true, value: (draft && draft.lotNo) || '', placeholder: '選擇要報廢的批號',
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
      else E.showToast('該批號目前庫別無正餘量', 'error');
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
        return E.showToast('請完整填寫型號、批號、正數報廢數量與原因', 'error');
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
        <h3 style="margin-top:0;">⚖️ 盤點調整（正數補入、負數扣除）</h3>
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
          <div><label>調整差額（如 +10 或 -5）</label><input type="number" id="fa-qty" class="input" step="0.0001" value="${initQty}" required /></div>
          <div><label>盤點原因（必填）</label><input type="text" id="fa-reason" class="input" placeholder="如：月底實盤差異調整" required /></div>
        </div>
        <button type="submit" class="btn btn-primary btn-block">⚖️ 確認送出盤點調整</button>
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
      if (!itemCode || !lotNo || Math.abs(qty) < 0.0001 || !reason) return E.showToast('請填妥非零差額、批號與原因', 'error');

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

  /* ==================== 5. 流水帳（含防重複沖銷、作廢清除零組件綁定與更正重開預填） ==================== */
  function renderLedgerPanel() {
    const mount = document.getElementById('console-ledger-mount');
    if (!mount) return;
    if (!S.auth.isAuthorized) {
      mount.innerHTML = `<div class="empty-state">請先登入主控台帳號後再檢視流水帳。</div>`;
      return;
    }

    const chips = [
      { id: 'ALL', label: '全部' },
      { id: 'ACTIVE', label: '有效單據' },
      { id: 'TRANSFER', label: '調撥' },
      { id: 'ADJUST', label: '盤點調整' },
      { id: 'SCRAP', label: '有報廢/重工' },
      { id: 'VOIDED', label: '已作廢' },
      { id: 'REVERSAL', label: '紅字沖銷' }
    ];

    mount.innerHTML = `
      <div class="panel-header"><h2>📑 庫存與製程流水帳</h2></div>
      <div class="filter-bar">
        <input type="text" id="ledger-search-inp" class="input" value="${E.escapeHtml(CState.ledgerSearch)}" placeholder="🔍 搜尋單號、型號、圖號、料號、批號、PO、人員..." autocomplete="off" />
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
    searchInp.addEventListener('input', () => { CState.ledgerSearch = searchInp.value; renderLedgerRows(); });
    mount.querySelectorAll('[data-lstat]').forEach(btn => {
      btn.addEventListener('click', () => {
        CState.ledgerStatus = btn.dataset.lstat;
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
      tbody.innerHTML = `<tr><td colspan="7" class="empty-state">查無符合條件的流水帳紀錄。</td></tr>`;
      return;
    }

    const typeLabel = { INBOUND: '📥 進貨', TRANSFER: '🔄 調撥', WORKLOG: '⚙️ 報工', OUTBOUND: '🚚 出貨', ADJUST: '⚖️ 盤點', REVERSAL: '↩️ 沖銷' };

    tbody.innerHTML = list.slice(0, 200).map(tx => {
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
    }).join('');

    tbody.querySelectorAll('[data-void-tx]').forEach(btn => {
      btn.addEventListener('click', () => handleVoidTransaction(btn.dataset.voidTx, btn.dataset.reopen === '1'));
    });
  }

  async function handleVoidTransaction(txId, reopenAfter = false) {
    const orig = S.transactions && S.transactions[txId];
    if (!orig || orig.status !== 'ACTIVE' || orig.txType === 'REVERSAL') return;

    const alreadyReversed = Object.values(S.transactions || {}).some(t =>
      t && t.txType === 'REVERSAL' && t.reversalOfTxId === txId
    );
    if (alreadyReversed) {
      return E.showToast(`單號 ${txId} 已存在對應紅字沖銷單，為防止重複倒扣已攔截`, 'error');
    }

    const reason = await openReasonModal({
      title: `${reopenAfter ? '🔁 作廢並重開更正' : '↩️ 作廢沖銷單據'}：${txId}`,
      message: `將同批原子寫入 VOIDED 與紅字沖銷單抵銷原帳目（${orig.itemCode} 數量 ${orig.goodQty}），絕不留單邊殘帳。`,
      placeholder: '請輸入作廢或更正原因（必填）',
      confirmText: reopenAfter ? '確認作廢並前往重開' : '確認紅字沖銷'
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

    // 若作廢的是零組件補扣報工單，自動清除對應排程零組件上的 deductedTxId 參照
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

  /* ==================== [V6 第 2/3 段結束，請接著貼第 3/3 段] ==================== */
  /* ==================== 6. 製程 BOM 積木編輯器與卡片管理列 ==================== */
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
            <h3 style="margin:0;">🧩 製程 BOM 管理編輯器</h3>
            <div class="muted" style="font-size:0.82rem;">選擇成品或半成品建立／修改多階製程站別與底層用料配方</div>
          </div>
          <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap;">
            <div style="min-width:230px;"><select id="bom-pick-code" class="input">${pickOpts}</select></div>
            <button type="button" class="btn btn-primary btn-sm" id="btn-bom-open-edit">✏️ 編輯 / 新建 BOM</button>
            ${CState.bomEditorOpen ? `<button type="button" class="btn btn-outline btn-sm" id="btn-bom-close-edit">收合編輯器</button>` : ''}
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
      if (!code) return E.showToast('請先選擇要設定 BOM 的型號', 'error');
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
    const itemOpts = `<option value="">-- 選擇原料／半成品 --</option>` + buildItemOptionsHtml(null, '', 'TYPE');

    const stepsHtml = draft.steps.map((st, sIdx) => `
      <div class="step-editor-card" data-sidx="${sIdx}">
        <div class="step-editor-top">
          <strong>第 ${sIdx + 1} 站${sIdx === draft.steps.length - 1 ? '（末站完工入庫）' : ''}</strong>
          <div style="display:flex; gap:6px;">
            <button type="button" class="btn btn-outline btn-sm btn-bom-add-inp" data-sidx="${sIdx}">＋ 加原料</button>
            ${draft.steps.length > 1 ? `<button type="button" class="btn btn-danger btn-sm btn-bom-del-step" data-sidx="${sIdx}">刪除此站</button>` : ''}
          </div>
        </div>
        <div class="form-row-2">
          <div><label>站別名稱</label><input type="text" class="input bom-step-name" data-sidx="${sIdx}" value="${E.escapeHtml(st.stepName)}" placeholder="如：組裝、精修、包裝" /></div>
          <div><label>預估不良率 (%)</label><input type="number" class="input bom-step-scrap" data-sidx="${sIdx}" min="0" max="90" step="0.1" value="${st.scrapRate}" /></div>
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
            <button type="button" class="btn btn-outline btn-sm" id="btn-bom-add-step">＋ 新增製程站別</button>
          </div>
          ${stepsHtml}
          <div class="form-row">
            <label>BOM 備註（選填）</label>
            <input type="text" id="bom-draft-note" class="input" value="${E.escapeHtml(draft.note || '')}" placeholder="如：標準組裝規格" />
          </div>
          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            <button type="button" class="btn btn-primary" id="btn-bom-save">💾 儲存製程 BOM</button>
            ${S.boms && S.boms[draft.itemCode] ? `<button type="button" class="btn btn-danger" id="btn-bom-delete">🗑️ 刪除此 BOM</button>` : ''}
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
        return E.showToast('錯誤：原料不可指定為成品自己（循環配方）', 'error');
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
    if (!confirm(`確定刪除「${itemCode}」的製程 BOM 配方？`)) return;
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

  function decoratePublicBomCards() {
    const viewer = document.getElementById('public-bom-viewer');
    if (!viewer) return;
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
  }

  function startBomCardObserver() {
    const viewer = document.getElementById('public-bom-viewer');
    if (!viewer || CState.bomObserver) return;
    CState.bomObserver = new MutationObserver(() => decoratePublicBomCards());
    CState.bomObserver.observe(viewer, { childList: true });
  }

  /* ==================== 7. 主控台管理（排程 / 帳務健檢修復 / 歷史舊單 / 料號主檔 / 白名單 / 履歷） ==================== */
  function collectAccountHealthIssues() {
    const txs = S.transactions || {};
    const scheds = S.schedules || {};
    const items = S.items || {};

    // 1. 作廢但缺少對應紅字沖銷單
    const reversedSet = new Set();
    Object.values(txs).forEach(tx => {
      if (tx && tx.txType === 'REVERSAL' && tx.reversalOfTxId) reversedSet.add(tx.reversalOfTxId);
    });
    const unreversedVoids = Object.values(txs)
      .filter(tx => tx && tx.status === 'VOIDED' && tx.txType !== 'REVERSAL' && !reversedSet.has(tx.txId))
      .sort((a, b) => String(b.txDate || '').localeCompare(String(a.txDate || '')));

    // 2. 已結案但尚未寫入 OUTBOUND 且現貨仍有非 Excel 餘量（且未標記免扣）
    const outQtyBySched = {};
    Object.values(txs).forEach(tx => {
      if (tx && tx.status === 'ACTIVE' && tx.txType === 'OUTBOUND' && tx.schedId) {
        outQtyBySched[tx.schedId] = E.roundQty((outQtyBySched[tx.schedId] || 0) + (Number(tx.goodQty) || 0));
      }
    });

    const closedUndeducted = [];
    const pendingCompRows = [];

    Object.values(scheds).forEach(sc => {
      if (!sc) return;
      const st = String(sc.status || 'OPEN').toUpperCase();
      if (st !== 'CLOSED' && st !== 'AUTO_CLOSED') return;

      const code = sc.itemCode;
      const qty = E.roundQty(Number(sc.qty) || 0);
      const outQ = E.roundQty(outQtyBySched[sc.schedId] || 0);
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

    // 3. 負數批號清單（含同庫別可對沖的正批號資訊）
    const negLots = [];
    const scanNegMap = (map, loc) => {
      Object.entries(map || {}).forEach(([k, q]) => {
        const val = E.roundQty(Number(q) || 0);
        if (val < -0.0001) {
          const [code, lotNo] = k.split('||');
          const posAvail = getAvailableLotsForItem(code, loc).filter(l => l.qty > 0.0001);
          const posSum = E.roundQty(posAvail.reduce((acc, l) => acc + l.qty, 0));
          negLots.push({ loc, code, lotNo, qty: val, posSum, posCount: posAvail.length });
        }
      });
    };
    scanNegMap(S.computed.whLots, 'WH');
    scanNegMap(S.computed.lots, 'FLOOR');

    // 4. 料號拼字相近疑似錯號（如 42177-Carrer <-> 42177-Carrier）
    const activeCodes = Object.keys(items).filter(c => items[c] && !items[c].archived).sort();
    const typoPairs = [];
    for (let i = 0; i < activeCodes.length; i++) {
      for (let j = i + 1; j < activeCodes.length; j++) {
        if (isLikelyTypoPair(activeCodes[i], activeCodes[j])) {
          const score = (c) => {
            let s = 0;
            if (S.boms && S.boms[c]) s += 20;
            if (items[c] && items[c].whManagedByExcel) s += 15;
            Object.values(txs).forEach(t => { if (t && t.status === 'ACTIVE' && t.itemCode === c) s += 1; });
            Object.values(scheds).forEach(sc => { if (sc && sc.itemCode === c) s += 3; });
            return s;
          };
          const sA = score(activeCodes[i]), sB = score(activeCodes[j]);
          const [wrongCode, targetCode] = sA <= sB ? [activeCodes[i], activeCodes[j]] : [activeCodes[j], activeCodes[i]];
          typoPairs.push({ wrongCode, targetCode, scoreWrong: Math.min(sA, sB), scoreTarget: Math.max(sA, sB) });
        }
      }
    }

    const totalAlertCount = unreversedVoids.length + closedUndeducted.length + negLots.length + typoPairs.length;
    return { unreversedVoids, closedUndeducted, negLots, typoPairs, pendingCompRows, totalAlertCount };
  }

  function renderAdminPanel() {
    const mount = document.getElementById('console-admin-mount');
    if (!mount) return;
    if (!S.auth.isAuthorized || S.auth.role !== 'admin') {
      mount.innerHTML = `<div class="empty-state">此區塊僅限系統管理員存取。</div>`;
      return;
    }

    const health = collectAccountHealthIssues();
    const tabs = [
      { id: 'schedules', label: '📅 出貨排程' },
      { id: 'health', label: '🩺 帳務健檢與修復', badge: health.totalAlertCount },
      { id: 'history', label: '📜 歷史舊單建檔' },
      { id: 'items', label: '📦 料號主檔（圖號／料號）' },
      { id: 'whitelist', label: '🔐 白名單權限' },
      { id: 'audit', label: '🕵️ 操作履歷' }
    ];

    mount.innerHTML = `
      <div class="panel-header"><h2>🛡️ 主控台管理</h2></div>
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

  /* ---------- 7.0 主控台：帳務健檢與一鍵修復中心 ---------- */
  async function handleFixUnreversedVoid(txId, mode) {
    const orig = S.transactions && S.transactions[txId];
    if (!orig) return E.showToast('找不到該筆流水帳', 'error');

    const ts = serverNow(), logId = genId('LOGFX'), qId = genId('QFX');
    const updates = { 'private_console/sync_flags/mirrorDirty': true };

    if (mode === 'REVERSE') {
      const ok = confirm(`確定為已作廢單號「${txId}」（${orig.itemCode} 批號:${orig.lotNo || '--'} 數量:${orig.goodQty}）補建紅字沖銷單？\n\n補建後此筆虛增／殘留的庫存將立刻平帳歸零。`);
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
      const ok = confirm(`確定將「${txId}」（${orig.itemCode} 數量:${orig.goodQty}）恢復為「有效單據 ACTIVE」？\n\n（總庫存不變，僅解除單邊 VOIDED 異常標記）`);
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
        return E.showToast(`${locTxt}沒有可用的正數批號可供對沖，請改用「盤點補平」`, 'error');
      }
      const donorLines = donors.map(d => `• 從正批號 [${d.lotNo}] 移出：-${d.take}`).join('\n');
      const ok = confirm(
        `確定進行同庫別批號對沖（${itemCode} ${locTxt}總庫存完全不變）？\n\n` +
        `${donorLines}\n• 補入負批號 [${negLotNo}]：+${totalMoved}` +
        (rem > 0.0001 ? `\n\n（註：正批總額僅 ${totalMoved}，對沖後 [${negLotNo}] 將縮減為 -${rem}）` : `\n\n對沖後 [${negLotNo}] 將直接歸零消失！`)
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
      const ok = confirm(`確定以盤點補入方式將 ${itemCode} [${negLotNo}]（${locTxt}）從 -${need} 直接補平至 0？\n\n（注意：這會讓 ${itemCode} 的${locTxt}總庫存增加 +${need}）`);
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
      `確定將疑似拼字錯誤的型號「${wrongCode}」全面合併至正確型號「${targetCode}」？\n\n` +
      `系統將自動遷移：\n` +
      `• 所有流水帳（含報工耗料）\n` +
      `• 所有排程、用料與零組件快照\n` +
      `• 所有 BOM 原料參照與期初餘額\n` +
      `• 合併後自動移除錯號「${wrongCode}」\n\n` +
      `（若兩者原本就是不同料號，請按「取消」！）`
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

      ${h.totalAlertCount === 0 && h.pendingCompRows.length === 0 ? `<div class="card health-section-card sev-ok"><div class="ok-callout" style="margin:0;">✅ 全部帳務、複式沖銷、已結案扣帳、批號與料號皆健康無異常！</div></div>` : ''}

      <div class="card health-section-card ${h.unreversedVoids.length ? 'sev-high' : 'sev-ok'}">
        <h4 style="margin:0 0 8px;">1. 複式帳檢查：作廢單缺少紅字沖銷（${h.unreversedVoids.length} 筆）</h4>
        ${h.unreversedVoids.length === 0 ? `<div class="muted">✅ 正常，所有已作廢單據皆已成對沖銷。</div>` : `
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
                      <button type="button" class="btn btn-danger btn-sm" data-hfix-void="${E.escapeHtml(tx.txId)}" data-hfix-mode="REVERSE">↩️ 補建紅字沖銷單</button>
                      <button type="button" class="btn btn-outline btn-sm" data-hfix-void="${E.escapeHtml(tx.txId)}" data-hfix-mode="RESTORE">恢復有效單</button>
                    </td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>`}
      </div>

      <div class="card health-section-card ${h.closedUndeducted.length ? 'sev-warn' : 'sev-ok'}">
        <h4 style="margin:0 0 8px;">2. 已結案訂單尚未寫入出貨扣帳（${h.closedUndeducted.length} 筆）</h4>
        ${h.closedUndeducted.length === 0 ? `<div class="muted">✅ 正常，無殘留未扣帳之已結案訂單。</div>` : `
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>PO#LINE / INV</th><th>出貨日</th><th>型號</th><th class="num">缺扣數量</th><th>目前現貨（非Excel庫/現場）</th><th>一鍵修復</th></tr></thead>
              <tbody>
                ${h.closedUndeducted.map(({ sc, missingQ, nonExcelWh, flPos }) => `
                  <tr>
                    <td><strong>${E.escapeHtml(getOrderNo(sc))}${sc.poLine ? '#' + E.escapeHtml(sc.poLine) : ''}</strong>${sc.invoiceNo ? ` <span class="badge badge-blue">${E.escapeHtml(sc.invoiceNo)}</span>` : ''}</td>
                    <td>${E.escapeHtml(sc.dueDate || '--')}</td>
                    <td><strong>${E.escapeHtml(sc.itemCode)}</strong></td>
                    <td class="num"><strong>${missingQ}</strong></td>
                    <td>庫非Excel: <strong>${nonExcelWh}</strong> ／ 現場: <strong>${flPos}</strong></td>
                    <td style="white-space:nowrap;">
                      <button type="button" class="btn btn-danger btn-sm" data-hfix-deduct="${E.escapeHtml(sc.schedId)}" data-hfix-qty="${missingQ}">🚚 補扣庫存(${missingQ})</button>
                      <button type="button" class="btn btn-outline btn-sm" data-hfix-exempt="${E.escapeHtml(sc.schedId)}">📌 標記免扣</button>
                      <button type="button" class="btn btn-outline btn-sm" data-hfix-open="${E.escapeHtml(sc.schedId)}">🔍</button>
                    </td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>`}
      </div>

      <div class="card health-section-card ${h.typoPairs.length ? 'sev-warn' : 'sev-ok'}">
        <h4 style="margin:0 0 8px;">3. 疑似拼字誤差重號（${h.typoPairs.length} 組）</h4>
        ${h.typoPairs.length === 0 ? `<div class="muted">✅ 正常，料號主檔無數字相同且英文差 1~2 碼的疑似錯號。</div>` : `
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>疑似錯號（筆數較少）</th><th>建議合併至正確型號</th><th>一鍵修復</th></tr></thead>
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
        <h4 style="margin:0 0 8px;">4. 負數批號餘量（${h.negLots.length} 筆）</h4>
        ${h.negLots.length === 0 ? `<div class="muted">✅ 正常，所有批號餘量皆為非負數。</div>` : `
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>庫別</th><th>型號</th><th>負數批號</th><th class="num">目前餘量</th><th>同庫別可用正批合計</th><th>一鍵修復</th></tr></thead>
              <tbody>
                ${h.negLots.map(n => `
                  <tr>
                    <td>${n.loc === 'WH' ? '🏬庫房' : '🏭現場'}</td>
                    <td><strong>${E.escapeHtml(n.code)}</strong></td>
                    <td><code>${E.escapeHtml(n.lotNo)}</code></td>
                    <td class="num"><strong style="color:#dc2626;">${n.qty}</strong></td>
                    <td>${n.posSum > 0 ? `<span class="badge badge-green">正批合計 ${n.posSum}（${n.posCount}批）</span>` : `<span class="muted">無可用正批</span>`}</td>
                    <td style="white-space:nowrap;">
                      ${n.posSum > 0 ? `<button type="button" class="btn btn-primary btn-sm" data-hfix-neg="OFFSET" data-nloc="${n.loc}" data-ncode="${E.escapeHtml(n.code)}" data-nlot="${E.escapeHtml(n.lotNo)}" data-nqty="${n.qty}">⚖️ 正批對沖歸零</button>` : ''}
                      <button type="button" class="btn btn-outline btn-sm" data-hfix-neg="ZERO" data-nloc="${n.loc}" data-ncode="${E.escapeHtml(n.code)}" data-nlot="${E.escapeHtml(n.lotNo)}" data-nqty="${n.qty}">⚖️ 盤點補平</button>
                    </td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>`}
      </div>

      <div class="card health-section-card ${h.pendingCompRows.length ? 'sev-info' : 'sev-ok'}">
        <h4 style="margin:0 0 8px;">5. 已鎖定零組件尚未補扣現場庫存（${h.pendingCompRows.length} 筆成品）</h4>
        ${h.pendingCompRows.length === 0 ? `<div class="muted">✅ 正常，無待補扣之手動零組件。</div>` : `
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>訂單 PO#LINE</th><th>成品（批號）</th><th>待扣零組件數</th><th>操作</th></tr></thead>
              <tbody>
                ${h.pendingCompRows.map(p => `
                  <tr>
                    <td><strong>${E.escapeHtml(getOrderNo(p.sc))}${p.sc.poLine ? '#' + E.escapeHtml(p.sc.poLine) : ''}</strong></td>
                    <td><strong>${E.escapeHtml(p.row.itemCode)}</strong>（<code>${E.escapeHtml(p.row.lotNo || '--')}</code>）</td>
                    <td><span class="badge badge-yellow">尚有 ${p.pendingCount} 件未扣</span></td>
                    <td style="white-space:nowrap;">
                      <button type="button" class="btn btn-danger btn-sm" data-hfix-comp-sid="${E.escapeHtml(p.sc.schedId)}" data-hfix-comp-idx="${p.rowIdx}">📉 補扣零組件庫存</button>
                      <button type="button" class="btn btn-outline btn-sm" data-hfix-open="${E.escapeHtml(p.sc.schedId)}" data-hfix-exp="${E.escapeHtml(p.sc.schedId + '__' + p.rowIdx)}">🔍 展開核對</button>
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

  /* ---------- 7.1 主控台：出貨排程管理（手動結案支援同步扣庫存） ---------- */
  function renderAdminSchedules(box) {
    box.innerHTML = `
      <div class="card">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:10px;">
          <div class="chip-group" id="admin-sched-filter-chips">
            <button type="button" class="chip ${(CState.schedViewFilter || 'OPEN') === 'OPEN' ? 'active' : ''}" data-scfilter="OPEN">📌 待出貨（預設）</button>
            <button type="button" class="chip ${CState.schedViewFilter === 'CLOSED' ? 'active' : ''}" data-scfilter="CLOSED">☁️ 已出完貨（雲端紀錄）</button>
            <button type="button" class="chip ${CState.schedViewFilter === 'ALL' ? 'active' : ''}" data-scfilter="ALL">全部</button>
          </div>
          <div style="display:flex; gap:8px; flex-wrap:wrap;">
            <button type="button" class="btn btn-outline btn-sm" id="btn-adm-sched-excel">📥 Excel 導入排程</button>
            <button type="button" class="btn btn-primary btn-sm" id="btn-adm-sched-new">＋ 新增訂單排程</button>
          </div>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>燈號</th><th>PO 單號 / 接單日</th><th>品項分批明細</th><th>最早出貨日</th><th class="num">已出 / 總數</th><th>操作</th></tr></thead>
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
      tbody.innerHTML = `<tr><td colspan="6" class="empty-state">目前此分類無訂單排程。</td></tr>`;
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
          <td>
            <button type="button" class="btn btn-outline btn-sm" data-adm-detail="${E.escapeHtml(firstSid)}">🔍 詳情</button>
            <button type="button" class="btn btn-outline btn-sm" data-adm-edit="${E.escapeHtml(g.orderNo)}">✏️ 修改</button>
          </td>
        </tr>`;
    }).join('');

    tbody.querySelectorAll('[data-adm-detail]').forEach(b => b.addEventListener('click', () => openOrderDetailModal(b.dataset.admDetail)));
    tbody.querySelectorAll('[data-adm-edit]').forEach(b => b.addEventListener('click', () => openEditOrderModal(b.dataset.admEdit)));
  }

  function openCreateOrderModal() {
    if (!S.auth.isAuthorized || S.auth.role !== 'admin') return E.showToast('僅限管理員新增排程', 'error');
    const itemOpts = buildItemOptionsHtml(null, '', 'DUAL');
    const wrap = document.createElement('div');
    wrap.className = 'wms-modal-backdrop';
    wrap.innerHTML = `
      <div class="wms-modal wide">
        <div style="display:flex; justify-content:space-between; align-items:center;">
          <h3 style="margin:0;">＋ 新增出貨訂單排程</h3>
          <button type="button" class="btn btn-outline btn-sm" id="co-close-x">✕</button>
        </div>
        <div class="form-row-3" style="margin-top:10px;">
          <div><label>PO 訂單編號</label><input type="text" id="co-po" class="input" placeholder="如：4540168685" required /></div>
          <div><label>接單日期</label><input type="date" id="co-odate" class="input" value="${localTodayStr(0)}" /></div>
          <div><label>優先權（1最高）</label><input type="number" id="co-pri" class="input" min="1" max="99" value="1" /></div>
        </div>
        <div class="order-lines-box">
          <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
            <strong style="font-size:0.86rem;">品項分批（型號 / LINE / 總數 / 本批數 / INVOICE / 出貨日）</strong>
            <button type="button" class="btn btn-outline btn-sm" id="co-add-line">＋ 新增一列</button>
          </div>
          <div id="co-lines"></div>
        </div>
        <div class="form-row"><label>備註（選填）</label><input type="text" id="co-note" class="input" placeholder="選填" /></div>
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

      if (cnt === 0) return E.showToast('請至少填寫一筆有效的品項與數量', 'error');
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
    if (!S.auth.isAuthorized || S.auth.role !== 'admin') return E.showToast('僅限管理員修改排程', 'error');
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
          <h3 style="margin:0;">✏️ 修改訂單排程：${E.escapeHtml(orderNo)}</h3>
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
            將「待出貨」改為「✅ 已出貨」時，自動扣除現貨庫存（優先扣庫房非 Excel 託管批號，不留幽靈庫存）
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
      const row = document.createElement('div');
      row.className = 'order-line-row edit-mode';
      row.dataset.sid = sc ? sc.schedId : '';
      const curSt = sc ? (sc.status === 'CLOSED' || sc.status === 'AUTO_CLOSED' ? 'CLOSED' : (sc.issueFlag ? 'ISSUE' : 'OPEN')) : 'OPEN';
      row.innerHTML = `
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
        <button type="button" class="btn btn-danger btn-sm eo-del" title="刪除此分批">✕</button>`;

      const sel = row.querySelector('.eo-item');
      if (sc && selectHasValue(sel, sc.itemCode)) sel.value = sc.itemCode;
      row.querySelector('.eo-del').addEventListener('click', () => {
        if (sc && sc.schedId) deletedSids.add(sc.schedId);
        row.remove();
      });
      linesWrap.appendChild(row);
      scanAndEnhanceAllControls(row);
    };

    lines.forEach(appendRow);
    wrap.querySelector('#eo-add-line').addEventListener('click', () => appendRow(null));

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
      const allocSnap = computeGlobalOrderMaterialAllocations();

      // 共用虛擬庫存池，避免同單多列重複扣除同一批現貨
      const whNonExcelPool = {};
      const flPool = {};
      Object.entries(S.computed.whLots || {}).forEach(([k, q]) => {
        const val = E.roundQty(Number(q) || 0);
        if (val <= 0.0001) return;
        const [c, l] = k.split('||');
        if (!c || !l || isWhExcelSyncedLot(c, l)) return;
        if (!whNonExcelPool[c]) whNonExcelPool[c] = [];
        whNonExcelPool[c].push({ lotNo: l, qty: val });
      });
      Object.entries(S.computed.lots || {}).forEach(([k, q]) => {
        const val = E.roundQty(Number(q) || 0);
        if (val <= 0.0001) return;
        const [c, l] = k.split('||');
        if (!c || !l) return;
        if (!flPool[c]) flPool[c] = [];
        flPool[c].push({ lotNo: l, qty: val });
      });

      deletedSids.forEach(sid => { updates[`public_view/schedules/${sid}`] = null; });

      for (const rEl of linesWrap.querySelectorAll('.order-line-row')) {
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
          status: st, issueFlag: st === 'ISSUE', note, updatedAt: ts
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

          // 從 OPEN 手動改為 CLOSED 且勾選自動扣帳時，同步寫入 OUTBOUND 扣除現貨
          if (autoDeductClosed && oldStatusU !== 'CLOSED' && oldStatusU !== 'AUTO_CLOSED') {
            const linkedOut = E.roundQty(
              Object.values(S.transactions || {})
                .filter(tx => tx && tx.status === 'ACTIVE' && tx.txType === 'OUTBOUND' && tx.schedId === sid)
                .reduce((acc, tx) => acc + (Number(tx.goodQty) || 0), 0)
            );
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
            consumePool(flPool[code], 'FLOOR');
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

  /* ---------- 7.2 主控台：歷史舊出貨資料手動 KEY 單與修正（不動現有庫存） ---------- */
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
      listTbody.innerHTML = `<tr><td colspan="6" class="empty-state">目前查無符合條件的歷史已出貨紀錄。</td></tr>`;
      return;
    }

    listTbody.innerHTML = list.slice(0, 120).map(sc => {
      const mb = Array.isArray(sc.materialBreakdown) ? sc.materialBreakdown : [];
      const lotSummary = mb.length ? mb.map(r => r.lotNo).join('、') : '--';
      const compCount = mb.reduce((acc, r) => acc + (Array.isArray(r.components) ? r.components.length : 0), 0);
      return `
        <tr>
          <td><strong>${E.escapeHtml(sc.dueDate || '--')}</strong></td>
          <td><strong>${E.escapeHtml(getOrderNo(sc))}${sc.poLine ? '#' + E.escapeHtml(sc.poLine) : ''}</strong>${sc.invoiceNo ? `<div><span class="badge badge-blue">${E.escapeHtml(sc.invoiceNo)}</span></div>` : ''}</td>
          <td><strong>${E.escapeHtml(sc.itemCode)}</strong><div class="muted" style="font-size:0.78rem;">批號：${E.escapeHtml(lotSummary)}</div></td>
          <td class="num"><strong>${E.roundQty(Number(sc.qty) || 0)}</strong></td>
          <td>${compCount > 0 ? `<span class="badge badge-green">已鎖定 ${compCount} 件</span>` : `<span class="muted">點擊檢視可自動追溯／補填</span>`}</td>
          <td style="white-space:nowrap;">
            <button type="button" class="btn btn-outline btn-sm" data-ah-view="${E.escapeHtml(sc.schedId)}">🔍 檢視／改零組件</button>
            <button type="button" class="btn btn-outline btn-sm" data-ah-edit="${E.escapeHtml(sc.schedId)}">✏️ 載入修改</button>
            ${sc.source === 'HIST_MANUAL' ? `<button type="button" class="btn btn-danger btn-sm" data-ah-del="${E.escapeHtml(sc.schedId)}">🗑️</button>` : ''}
          </td>
        </tr>`;
    }).join('');

    const box = document.getElementById('admin-sub-body');
    listTbody.querySelectorAll('[data-ah-view]').forEach(b => b.addEventListener('click', () => openOrderDetailModal(b.dataset.ahView)));
    listTbody.querySelectorAll('[data-ah-edit]').forEach(b => b.addEventListener('click', () => {
      CState.histEditSchedId = b.dataset.ahEdit;
      if (box) {
        renderAdminHistory(box);
        box.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }));
    listTbody.querySelectorAll('[data-ah-del]').forEach(b => b.addEventListener('click', async () => {
      const sid = b.dataset.ahDel;
      if (!confirm(`確定刪除手動補登的舊出貨紀錄「${sid}」？`)) return;
      const ts = serverNow(), logId = genId('LOGH'), qId = genId('QH');
      const audit = { logId, action: 'HIST_DELETE', refTxId: sid, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: sid, reason: '刪除手動補登之歷史舊出貨紀錄', serverTime: ts };
      await commitMultiPath({
        [`public_view/schedules/${sid}`]: null,
        [`private_console/audit_logs/${logId}`]: audit,
        [`private_console/sync_queue/${qId}`]: audit,
        'private_console/sync_flags/mirrorDirty': true
      });
      if (CState.histEditSchedId === sid) CState.histEditSchedId = null;
      E.showToast('已刪除該筆補登舊單', 'success');
      if (box) renderAdminHistory(box);
    }));
  }

  function renderAdminHistory(box) {
    const editSid = CState.histEditSchedId || '';
    const editSc = editSid ? (S.schedules && S.schedules[editSid]) : null;
    const editMb = editSc && Array.isArray(editSc.materialBreakdown) ? editSc.materialBreakdown : [];
    const firstRow = editMb[0] || null;
    const extraRows = editMb.length > 1 ? editMb.slice(1) : [];

    const itemOpts = buildItemOptionsHtml(null, editSc ? editSc.itemCode : '', 'DUAL');
    const compItemOpts = buildItemOptionsHtml(null, '', 'DUAL');

    box.innerHTML = `
      <div class="card" style="margin-bottom:14px; border:${editSc ? '2px solid #f59e0b' : '1px solid var(--border)'};">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:8px;">
          <h4 style="margin:0;">${editSc ? `✏️ 修改舊出貨紀錄：${E.escapeHtml(getOrderNo(editSc))} (${E.escapeHtml(editSc.itemCode)})` : '📜 手動 KEY 歷史舊出貨資料（含成品批號與零組件進貨來源）'}</h4>
          ${editSc ? `<button type="button" class="btn btn-outline btn-sm" id="ah-cancel-edit">取消修改・改回新增</button>` : ''}
        </div>
        <div class="ok-callout" style="margin-bottom:10px;">
          🛡️ 這裡建立或修改的舊出貨紀錄會直接標記為 <strong>✅ 已出貨（鎖定保護）</strong>，<strong>絕對不會扣除目前的即時庫存</strong>，也不會被每日 OPOR 同步覆蓋。
        </div>
        ${extraRows.length > 0 ? `<div class="yellow-callout">提醒：此單原本有多筆出貨批號，本表單載入第 1 筆（其餘 ${extraRows.length} 筆將自動保留）；若要逐筆修改所有批號，建議點下方「🔍 檢視／改零組件」。</div>` : ''}

        <form id="form-admin-history">
          <div class="form-row-4">
            <div><label>PO 訂單號碼 *</label><input type="text" id="ah-po" class="input" value="${E.escapeHtml(editSc ? getOrderNo(editSc) : '')}" placeholder="如：4540151234" required /></div>
            <div><label>PO LINE</label><input type="text" id="ah-line" class="input" value="${E.escapeHtml(editSc ? (editSc.poLine || '') : '1')}" placeholder="如：1" /></div>
            <div><label>INVOICE（選填）</label><input type="text" id="ah-inv" class="input" value="${E.escapeHtml(editSc ? (editSc.invoiceNo || '') : '')}" placeholder="如：26-EX-088" /></div>
            <div><label>出貨日期 *</label><input type="date" id="ah-due" class="input" value="${E.escapeHtml(editSc && /^\d{4}-\d{2}-\d{2}$/.test(editSc.dueDate || '') ? editSc.dueDate : localTodayStr(0))}" required /></div>
          </div>

          <div class="form-row-4">
            <div><label>出貨成品型號 *</label><select id="ah-item" class="input" required>${itemOpts}</select></div>
            <div><label>出貨數量 *</label><input type="number" id="ah-qty" class="input" min="0.0001" step="0.0001" value="${editSc ? E.roundQty(Number(editSc.qty) || 1) : 1}" required /></div>
            <div><label>成品批號（如 WK-251015）*</label><div id="ah-lot-slot"></div></div>
            <div><label>成品產出／進貨日</label><input type="text" id="ah-indate" class="input" value="${E.escapeHtml(firstRow ? (firstRow.inDate || '') : '')}" placeholder="YYYY-MM-DD" /></div>
          </div>

          <div class="form-row-3">
            <div><label>接單日期（選填）</label><input type="date" id="ah-odate" class="input" value="${E.escapeHtml(editSc ? (editSc.orderDate || '') : '')}" /></div>
            <div><label>成品進貨來源／備註（選填）</label><input type="text" id="ah-self-src" class="input" value="${E.escapeHtml(firstRow ? (firstRow.sourceNote || '') : '')}" placeholder="如：現場組裝、廠商外購" /></div>
            <div><label>訂單備註（選填）</label><input type="text" id="ah-note" class="input" value="${E.escapeHtml(editSc ? (editSc.note || '') : '')}" placeholder="選填" /></div>
          </div>

          <div class="order-lines-box">
            <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:8px;">
              <strong style="font-size:0.85rem;">🔩 成品的組成零組件與進貨資料（零組件 / 進貨批號 / 進貨日 / 來源或廠商 / 用量）</strong>
              <div style="display:flex; gap:6px; flex-wrap:wrap;">
                <button type="button" class="btn btn-outline btn-sm" id="btn-ah-from-bom">🧩 依成品 BOM 帶入零組件</button>
                <button type="button" class="btn btn-outline btn-sm" id="btn-ah-add-comp">＋ 新增一列零組件</button>
              </div>
            </div>
            <div id="ah-comps-wrap"></div>
          </div>

          <button type="submit" class="btn btn-primary btn-block">${editSc ? '💾 儲存舊出貨紀錄修改（不動即時庫存）' : '💾 建檔歷史舊出貨資料（不動即時庫存）'}</button>
        </form>
      </div>

      <div class="card">
        <div class="filter-bar" style="margin-bottom:10px;">
          <input type="text" id="ah-search" class="input" value="${E.escapeHtml(CState.histSearchKw || '')}" placeholder="🔍 搜尋舊單 PO、INVOICE、型號、成品批號或零組件批號..." autocomplete="off" style="min-width:250px; flex:1 1 280px;" />
          <div class="chip-group">
            <button type="button" class="chip ${(CState.histFilterMode || 'ALL_CLOSED') === 'ALL_CLOSED' ? 'active' : ''}" data-hmode="ALL_CLOSED">✅ 全部已出貨紀錄</button>
            <button type="button" class="chip ${CState.histFilterMode === 'HIST' ? 'active' : ''}" data-hmode="HIST">📜 僅看手動補登舊單</button>
          </div>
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
      placeholder: '選擇批號或直接手打舊批號',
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
      if (!bom || !Array.isArray(bom.steps) || !bom.steps.length) {
        return E.showToast(`型號 ${code} 尚未建立製程 BOM，請手動按「＋ 新增一列零組件」`, 'error');
      }
      const qBase = E.roundQty(parseNumOrExpr(qtyInp.value, 1));
      const map = {};
      bom.steps.forEach(st => {
        (st.inputs || []).forEach(inp => {
          if (inp.itemCode && Number(inp.qtyPerUnit) > 0) {
            map[inp.itemCode] = E.roundQty((map[inp.itemCode] || 0) + E.roundQty(qBase * Number(inp.qtyPerUnit)));
          }
        });
      });
      const keys = Object.keys(map);
      if (!keys.length) return E.showToast('此 BOM 無下階原料', 'error');
      compsWrap.innerHTML = '';
      keys.forEach(k => appendHistCompRow({ itemCode: k, lotNo: '', inDate: '', sourceNote: '', qty: map[k] }));
      E.showToast(`已依 BOM 帶出 ${keys.length} 項零組件`, 'success');
    });

    const cancelEditBtn = box.querySelector('#ah-cancel-edit');
    if (cancelEditBtn) {
      cancelEditBtn.addEventListener('click', () => {
        CState.histEditSchedId = null;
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
        return E.showToast('請完整填寫 PO、成品型號、數量與成品批號', 'error');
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
        E.showToast(`已儲存歷史舊單：${po}（${code} × ${qty}）`, 'success');
        renderAdminHistory(box);
      } catch (err) { E.showToast('儲存失敗：' + err.message, 'error'); }
    });

    const searchInp = box.querySelector('#ah-search');
    searchInp.addEventListener('input', () => { CState.histSearchKw = searchInp.value; renderAdminHistoryTable(); });
    box.querySelectorAll('[data-hmode]').forEach(btn => {
      btn.addEventListener('click', () => {
        CState.histFilterMode = btn.dataset.hmode;
        box.querySelectorAll('[data-hmode]').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        renderAdminHistoryTable();
      });
    });

    scanAndEnhanceAllControls(box);
    renderAdminHistoryTable();
  }

  /* ---------- 7.3 主控台：料號主檔（含即時相似與拼字誤差預警、改號同步零組件快照） ---------- */
  function renderAdminItems(box) {
    box.innerHTML = `
      <div class="card" style="margin-bottom:14px;">
        <h4 style="margin:0 0 10px;">＋ 新增型號主檔（料號與圖號可擇一填或兩格都填）</h4>
        <form id="form-admin-new-item">
          <div class="form-row-4">
            <div><label>型號代碼</label><input type="text" id="ai-code" class="input" placeholder="如 400-PAD" required autocomplete="off" /></div>
            <div><label>品名規格</label><input type="text" id="ai-name" class="input" placeholder="如 400-PAD" autocomplete="off" /></div>
            <div><label>料號（選填）</label><input type="text" id="ai-part" class="input" placeholder="如 P-40001" autocomplete="off" /></div>
            <div><label>圖號（選填）</label><input type="text" id="ai-dwg" class="input" placeholder="如 DWG-400A" autocomplete="off" /></div>
          </div>
          <div id="ai-dup-warn" class="dup-warn-box hidden"></div>
          <div class="form-row-5" style="margin-top:8px;">
            <div>
              <label>類別</label>
              <select id="ai-type" class="input" data-no-search="1">
                <option value="RAW">原料 RAW</option>
                <option value="SEMI">半成品 SEMI</option>
                <option value="FG">成品 FG</option>
              </select>
            </div>
            <div><label>單位</label><input type="text" id="ai-unit" class="input" value="顆" /></div>
            <div><label>🏬 庫房期初</label><input type="number" id="ai-wh-init" class="input" value="0" /></div>
            <div><label>🏭 現場期初</label><input type="number" id="ai-fl-init" class="input" value="0" /></div>
            <div><label>安全庫存</label><input type="number" id="ai-safe" class="input" value="20" /></div>
          </div>
          <div style="display:flex; gap:8px; align-items:flex-end; margin-top:8px; flex-wrap:wrap;">
            <div style="flex:1 1 240px;"><label>備註</label><input type="text" id="ai-note" class="input" placeholder="選填" /></div>
            <button type="submit" class="btn btn-primary">＋ 建立型號</button>
          </div>
        </form>
      </div>

      <div class="card">
        <div class="filter-bar" style="margin-bottom:10px;">
          <input type="text" id="admin-item-search" class="input" value="${E.escapeHtml(CState.itemSearchKw)}" placeholder="🔍 搜尋型號、品名、料號、圖號..." autocomplete="off" />
          <div class="chip-group" id="admin-item-type-chips">
            <button type="button" class="chip ${CState.itemTypeFilter === 'ALL' ? 'active' : ''}" data-itype="ALL">全部</button>
            <button type="button" class="chip ${CState.itemTypeFilter === 'RAW' ? 'active' : ''}" data-itype="RAW">原料 RAW</button>
            <button type="button" class="chip ${CState.itemTypeFilter === 'SEMI' ? 'active' : ''}" data-itype="SEMI">半成品 SEMI</button>
            <button type="button" class="chip ${CState.itemTypeFilter === 'FG' ? 'active' : ''}" data-itype="FG">成品 FG</button>
            <button type="button" class="chip ${CState.itemTypeFilter === 'ARCHIVED' ? 'active' : ''}" data-itype="ARCHIVED">已停用</button>
          </div>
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
    const dupWarnEl = box.querySelector('#ai-dup-warn');

    const checkDuplicateLive = () => {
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
        const tag = isExact ? '【完全重複】' : (isTypo ? '【疑似拼字差1-2碼】' : '相似');
        const arch = it.archived ? '(已停用)' : '';
        return `<strong>${E.escapeHtml(it.code)}</strong>${arch}${formatItemSpecInline(it)} <span class="muted">${tag}</span>`;
      }).join(' ｜ ');
      dupWarnEl.className = `dup-warn-box ${(hasExact || hasTypo) ? 'is-danger' : ''}`;
      dupWarnEl.innerHTML = `${hasExact ? '🚨 <strong>資料庫已有完全相同的建檔</strong>' : (hasTypo ? '🚨 <strong>疑似拼字誤差，請核對是否應使用既有型號</strong>' : '⚠️ <strong>資料庫已有相似建檔，請確認是否重複</strong>')}：${preview}${hits.length > 5 ? ` ...等共 ${hits.length} 項` : ''}`;
      dupWarnEl.classList.remove('hidden');
    };

    [codeInp, partInp, dwgInp].forEach(el => el.addEventListener('input', checkDuplicateLive));

    box.querySelector('#form-admin-new-item').addEventListener('submit', async e => {
      e.preventDefault();
      if (!resolveAllCalcInputs(box)) return;
      const code = sanitizeFirebaseKey(codeInp.value);
      if (!code) return E.showToast('請輸入有效型號代碼', 'error');
      if (S.items && S.items[code]) return E.showToast(`型號「${code}」已存在，請直接用下方搜尋編輯`, 'error');

      const typoHits = Object.keys(S.items || {}).filter(k => S.items[k] && !S.items[k].archived && isLikelyTypoPair(code, k));
      if (typoHits.length > 0) {
        const ok = confirm(`⚠️ 拼字防呆提醒：欲建立的型號「${code}」與既有型號「${typoHits.join('、')}」非常相似（僅差 1~2 個英文字母）。\n\n確定這是一個全新不同料號、不是拼字誤差嗎？`);
        if (!ok) return;
      }

      const ts = serverNow(), logId = genId('LOGI'), qId = genId('QI');
      const rec = {
        code,
        name: box.querySelector('#ai-name').value.trim() || code,
        type: box.querySelector('#ai-type').value,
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
      const audit = { logId, action: 'ITEM_CREATE', refTxId: code, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: code, reason: `新增型號主檔 ${code}`, serverTime: ts };
      try {
        await commitMultiPath({
          [`public_view/items/${code}`]: rec,
          [`private_console/audit_logs/${logId}`]: audit,
          [`private_console/sync_queue/${qId}`]: audit,
          'private_console/sync_flags/itemsDirty': true,
          'private_console/sync_flags/mirrorDirty': true
        });
        E.showToast(`已建立型號：${code}`, 'success');
        renderAdminItems(box);
      } catch (err) { E.showToast('建立失敗：' + err.message, 'error'); }
    });

    const searchInp = box.querySelector('#admin-item-search');
    searchInp.addEventListener('input', () => {
      CState.itemSearchKw = searchInp.value;
      renderAdminItemsTable();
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

    if (countEl) {
      countEl.innerHTML = `顯示 <strong>${filtered.length}</strong> / 共 ${allItems.length} 項主檔${kw ? `（關鍵字：「${E.escapeHtml(kw)}」）` : ''}`;
    }

    if (filtered.length === 0) {
      tbody.innerHTML = `<tr><td colspan="6" class="empty-state">查無符合條件的料號主檔（可放心在上方建立新型號）。</td></tr>`;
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
        <td><span class="badge ${typeCls[it.type] || 'badge-raw'}">${E.escapeHtml(it.type || 'RAW')}</span></td>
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
        <h3>✏️ 編輯型號主檔：${E.escapeHtml(code)}</h3>
        <div class="form-row-2">
          <div><label>品名規格</label><input type="text" id="ei-name" class="input" value="${E.escapeHtml(it.name || code)}" /></div>
          <div>
            <label>類別</label>
            <select id="ei-type" class="input" data-no-search="1">
              <option value="RAW" ${it.type === 'RAW' ? 'selected' : ''}>原料 RAW</option>
              <option value="SEMI" ${it.type === 'SEMI' ? 'selected' : ''}>半成品 SEMI</option>
              <option value="FG" ${it.type === 'FG' ? 'selected' : ''}>成品 FG</option>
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
          <div><label>安全庫存</label><input type="number" id="ei-safe" class="input" value="${Number(it.safetyStock) || 0}" /></div>
        </div>
        <div class="form-row"><label>備註</label><input type="text" id="ei-note" class="input" value="${E.escapeHtml(it.note || '')}" /></div>
        <div class="wms-modal-actions">
          <button type="button" class="btn btn-outline" id="ei-cancel">取消</button>
          <button type="button" class="btn btn-primary" id="ei-save">💾 儲存變更</button>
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
    const newRaw = prompt(`將型號「${oldCode}」全面改名為新代碼（將同步更新 BOM、排程、用料與零組件快照、流水帳）：`, oldCode);
    if (!newRaw) return;
    const newCode = sanitizeFirebaseKey(newRaw);
    if (!newCode || newCode === oldCode) return;
    if (S.items[newCode]) return E.showToast(`目標代碼「${newCode}」已存在，若要整併請至「🩺 帳務健檢與修復」合併`, 'error');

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
      E.showToast(`已完成全面改號（含零組件追溯快照）：${oldCode} ➔ ${newCode}`, 'success');
    } catch (err) { E.showToast('改號失敗：' + err.message, 'error'); }
  }

  async function toggleArchiveItem(code) {
    const it = S.items && S.items[code];
    if (!it) return;
    const nextArch = !Boolean(it.archived);
    if (!confirm(`確定${nextArch ? '停用' : '重新啟用'}型號「${code}」？`)) return;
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

  /* ---------- 7.4 主控台：白名單權限管理 ---------- */
  function renderAdminWhitelist(box) {
    const list = Object.entries(CState.whitelist || {}).map(([k, v]) => ({ key: k, ...(v || {}) }));
    box.innerHTML = `
      <div class="card" style="margin-bottom:14px;">
        <h4 style="margin:0 0 10px;">＋ 新增授權人員 Gmail</h4>
        <form id="form-wl-add">
          <div class="form-row-4">
            <div><label>Google Email</label><input type="email" id="wl-email" class="input" placeholder="user@gmail.com" required /></div>
            <div><label>顯示名稱／稱呼</label><input type="text" id="wl-alias" class="input" placeholder="如：王小明" required /></div>
            <div>
              <label>權限角色</label>
              <select id="wl-role" class="input" data-no-search="1">
                <option value="operator">現場操作員 (operator)</option>
                <option value="admin">系統管理員 (admin)</option>
              </select>
            </div>
            <div style="display:flex; align-items:flex-end;"><button type="submit" class="btn btn-primary btn-block">＋ 加入白名單</button></div>
          </div>
        </form>
      </div>
      <div class="card">
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>Email</th><th>名稱</th><th>角色</th><th>狀態</th><th>操作</th></tr></thead>
            <tbody>
              ${list.length === 0 ? `<tr><td colspan="5" class="empty-state">尚無白名單紀錄。</td></tr>` : list.map(u => `
                <tr>
                  <td><strong>${E.escapeHtml(u.email || u.key.replace(/,/g, '.'))}</strong></td>
                  <td>${E.escapeHtml(u.alias || '--')}</td>
                  <td><span class="badge ${u.role === 'admin' ? 'badge-blue' : 'badge-green'}">${E.escapeHtml(u.role || 'operator')}</span></td>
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
        if (!confirm('確定移除此白名單帳號？')) return;
        await commitMultiPath({ [`private_console/whitelist/${k}`]: null });
        renderAdminWhitelist(box);
      });
    });
  }

  /* ---------- 7.5 主控台：操作履歷 ---------- */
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
        <h4 style="margin:0 0 10px;">🕵️ 最近 ${logs.length} 筆系統與自動同步操作履歷</h4>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>時間</th><th>動作</th><th>關聯單號</th><th>操作者</th><th>說明 / 原因</th></tr></thead>
            <tbody>
              ${logs.length === 0 ? `<tr><td colspan="5" class="empty-state">尚無操作履歷。</td></tr>` : logs.map(l => `
                <tr>
                  <td style="white-space:nowrap;">${fmtTs(l.serverTime)}</td>
                  <td><span class="badge badge-blue">${E.escapeHtml(l.action || '--')}</span></td>
                  <td><code>${E.escapeHtml(l.refTxId || '--')}</code></td>
                  <td><strong>${E.escapeHtml(l.operatorAlias || '--')}</strong><div class="muted" style="font-size:0.74rem;">${E.escapeHtml(l.operatorEmail || '')}</div></td>
                  <td>${E.escapeHtml(l.reason || '--')}</td>
                </tr>`).join('')}
            </tbody>
          </table>
        </div>
      </div>`;
  }

  /* ==================== 8. 登入驗證、權限切換與即時監聽 ==================== */
  function updateAuthUi() {
    const isAuth = Boolean(S.auth && S.auth.isAuthorized);
    const isAdmin = isAuth && S.auth.role === 'admin';

    const loginBtn = document.getElementById('btn-login-console');
    const userBox = document.getElementById('auth-user-box');
    const roleBadge = document.getElementById('auth-role-badge');
    const aliasEl = document.getElementById('auth-user-alias');

    if (loginBtn) loginBtn.classList.toggle('hidden', isAuth);
    if (userBox) userBox.classList.toggle('hidden', !isAuth);
    if (roleBadge) roleBadge.textContent = isAdmin ? '管理員' : '操作員';
    if (aliasEl) aliasEl.textContent = (S.auth && (S.auth.alias || S.auth.email)) || '--';

    document.querySelectorAll('.console-only').forEach(el => el.classList.toggle('hidden', !isAuth));
    document.querySelectorAll('.admin-only').forEach(el => el.classList.toggle('hidden', !isAdmin));

    renderBomConsole();
    if (S.ui.activeTab === 'field') renderFieldPanel();
    if (S.ui.activeTab === 'ledger') renderLedgerPanel();
    if (S.ui.activeTab === 'admin') renderAdminPanel();
    if (S.ui.activeTab === 'calendar') renderCalendarPanel();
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
        E.showToast(`帳號 ${user.email} 不在授權白名單中`, 'error');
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
      S.auth = { isAuthorized: true, email: 'demo@local', alias: '展示管理員', role: 'admin' };
      updateAuthUi();
      E.showToast('已進入本機展示管理員模式', 'success');
      return;
    }
    ensureFirebaseRefs();
    if (!S.authInstance) return E.showToast('Firebase 驗證模組尚未就緒', 'error');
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
    E.showToast('已登出主控台', 'info');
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

  /* ==================== 9. 生命週期掛載、同步健康燈監聽與全站事件同步 ==================== */
  let publicSyncTimer = null;

  function attachPublicSyncWatcher() {
    if (S.isDemoMode || CState.publicWatcherAttached) return;
    ensureFirebaseRefs();
    if (!S.db) return;
    CState.publicWatcherAttached = true;

    const triggerSync = () => {
      clearTimeout(publicSyncTimer);
      publicSyncTimer = setTimeout(() => {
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
    ensureCalendarTabAndPanel();
    document.querySelectorAll('.nav-tab').forEach(b => b.classList.toggle('active', b.dataset.tab === 'calendar'));
    document.querySelectorAll('.mnav-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === 'calendar'));
    document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('active', p.id === 'panel-calendar'));
    if (S.ui) S.ui.activeTab = 'calendar';
    renderCalendarPanel();
    scrollActiveNavIntoView('calendar');
  }

  function onTabChanged(tabName) {
    scrollActiveNavIntoView(tabName);
    if (tabName === 'inventory') initSmartInventorySearch();
    else if (tabName === 'readiness') renderUnifiedReadinessPanel();
    else if (tabName === 'calendar') activateCalendarTabExplicitly();
    else if (tabName === 'trace') setTimeout(() => enhanceTracePanelWithOrderHistory(), 60);
    else if (tabName === 'bom') renderBomConsole();
    else if (tabName === 'field') renderFieldPanel();
    else if (tabName === 'ledger') renderLedgerPanel();
    else if (tabName === 'admin') renderAdminPanel();
  }

  function onDataUpdated() {
    attachPublicSyncWatcher();
    const allocMap = computeGlobalOrderMaterialAllocations();
    renderSyncHealthBadges();
    renderShipReminderBar(allocMap);
    enhanceAndFilterInventoryTable();
    renderUnifiedReadinessPanel(CState.readinessUseScrapRate ? null : allocMap);

    if (S.ui.activeTab === 'calendar') renderCalendarPanel();
    else if (S.ui.activeTab === 'trace') enhanceTracePanelWithOrderHistory();
    else if (S.ui.activeTab === 'bom') decoratePublicBomCards();
    else if (S.ui.activeTab === 'ledger') renderLedgerRows();
    else if (S.ui.activeTab === 'admin') {
      if (CState.adminSubTab === 'schedules') renderAdminSchedulesTable();
      else if (CState.adminSubTab === 'health') renderAdminPanel();
      else if (CState.adminSubTab === 'history') renderAdminHistoryTable();
      else if (CState.adminSubTab === 'items') renderAdminItemsTable();
    }

    const masterSig = `${Object.keys(S.items || {}).length}-${Object.keys(S.boms || {}).length}`;
    if (masterSig !== CState.lastMasterSig) {
      CState.lastMasterSig = masterSig;
      if (S.ui.activeTab === 'bom') renderBomConsole();
    }

    if (S.auth && S.auth.isAuthorized) {
      checkAndAutoCloseSchedules();
    }
  }

  function init() {
    if (CState.initialized) return;
    CState.initialized = true;

    injectConsoleStyles();
    ensureCalendarTabAndPanel();
    bindNavScrollAutoCenter();
    initSmartInventorySearch();
    startReadinessObserver();
    startTraceObserver();
    startGlobalDomEnhancer();
    startBomCardObserver();
    initAuthBindings();
    attachPublicSyncWatcher();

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

    onDataUpdated();
    updateAuthUi();
  }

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
    collectAccountHealthIssues
  };
})();
