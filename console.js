/**
 * 現場物料與多階製程管理系統 - 主控台、圖號料號、Excel 11欄導入、自動結案、異常回報與FIFO用料履歷 (V2: console.js)
 * ----------------------------------------------------------------------
 * 搭配新版 database.rules.json、engine.js 與精簡版 index.html（含 SheetJS）。
 * 整合功能：
 * 1. 全站支援「圖號 (drawingNo) & 料號 (partNo)」雙格選填與搜尋。
 * 2. 電腦 Excel 11 欄自動導入（型號/料號/圖號/收到訂單日/PO NUMBER/PO LINE/訂單總數/INVOICE/出貨日/出貨數量/批號），
 *    支援 PO+LINE 群組對帳（同 PO 分批多 INVOICE 不重單）與一鍵下載範本。
 * 3. 公開「📅 出貨月曆」依各分批實際出貨日獨立顯示＋7天前提醒＋點擊檢視即時狀況。
 * 4. 交庫房且到達出貨日自動結案 (AUTO_CLOSED)＋「⚠️ 回報有問題」攔截與解除異常。
 * 5. 出貨端「🧾 本單用料與進貨批號 (FIFO)」自動展開 BOM 並依進貨日先進先出配批，支援點擊手動修正與鎖定保護。
 * 6. 全站打字搜尋選單、全站算式計算機（9*10 -> 90）、管理員流水帳「📅 改日期」、BOM 編輯與歸回 v1。
 */

window.AppConsole = (function () {
  const S = window.AppState;
  const E = window.AppEngine;

  const DRAFT_KEY = 'factory_wms_field_draft_v1';
  const LAST_WORKLOG_KEY = 'factory_wms_last_worklog_v1';
  const nowDateObj = new Date();

  const CState = {
    initialized: false,
    mounted: false,
    isVerifyingAuth: false,
    isCheckingAutoClose: false,
    fieldType: 'WORKLOG', // INBOUND | TRANSFER | WORKLOG | OUTBOUND | ADJUST
    replacesTxId: null,
    ledgerSearch: '',
    ledgerStatus: 'ALL',  // ALL | ACTIVE | SCRAP | ADJUST | TRANSFER | VOIDED | REVERSAL
    adminSubTab: 'schedules', // schedules | items | whitelist | audit
    whitelist: {},
    auditLogs: {},
    bomEditorOpen: false,
    bomDraft: null,
    selectedBomPickCode: '',
    calYear: nowDateObj.getFullYear(),
    calMonth: nowDateObj.getMonth(),
    calShowClosed: false,
    reminderCollapsed: false,
    lastMasterSig: '',
    listenersAttached: false,
    bomObserver: null,
    domObserver: null
  };

  /* ==================== 0. 注入主控台、月曆、異常回報與用料履歷樣式 ==================== */
  function injectConsoleStyles() {
    if (document.getElementById('console-injected-styles')) return;
    const style = document.createElement('style');
    style.id = 'console-injected-styles';
    style.textContent = `
      .field-mode-grid { display: grid; grid-template-columns: repeat(5, 1fr); gap: 10px; margin-bottom: 16px; }
      .big-mode-btn {
        border: 2px solid var(--border); background: var(--surface); border-radius: 14px;
        padding: 14px 8px; cursor: pointer; text-align: center; transition: all 0.15s;
        display: flex; flex-direction: column; align-items: center; gap: 5px; font-weight: 700; font-size: 0.9rem;
      }
      .big-mode-btn .ico { font-size: 1.6rem; line-height: 1; }
      .big-mode-btn.active { border-color: var(--primary); background: var(--blue-bg); color: #1e3a8a; box-shadow: var(--shadow); }
      @media (max-width: 820px) { .field-mode-grid { grid-template-columns: repeat(2, 1fr); } }
      body.mode-mobile .field-mode-grid { grid-template-columns: repeat(2, 1fr); }
      body.mode-mobile .big-mode-btn { padding: 16px 8px; font-size: 0.95rem; }

      .replace-banner {
        background: #fffbeb; border: 2px solid #f59e0b; color: #92400e;
        padding: 10px 14px; border-radius: 10px; margin-bottom: 14px;
        display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap;
      }
      .shortcut-card {
        background: #eff6ff; border: 1px solid #bfdbfe; border-radius: 10px;
        padding: 10px 14px; margin-bottom: 14px; display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap;
      }
      .rework-toggle-box {
        background: #fff7ed; border: 1px solid #fdba74; border-radius: 10px;
        padding: 10px 12px; margin: 10px 0; display: flex; align-items: flex-start; gap: 10px;
      }
      .rework-toggle-box input { width: 20px; height: 20px; margin-top: 2px; flex-shrink: 0; }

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
      .mat-alloc-card.wip-card { background: #f5f3ff; border-color: #c4b5fd; }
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

      /* 多品項／分批訂單填寫列 */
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
      .order-line-item-card.light-CLOSED { border-left: 4px solid #94a3b8; opacity: 0.82; }

      /* 本單用料與進貨批號 (FIFO) 區塊 */
      .mat-trace-box {
        background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 10px;
        padding: 10px 12px; margin-top: 8px;
      }
      .mat-trace-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 6px; }
      .mat-trace-table { width: 100%; border-collapse: collapse; font-size: 0.8rem; }
      .mat-trace-table th, .mat-trace-table td { padding: 5px 6px; border-bottom: 1px solid #e2e8f0; text-align: left; }
      .mat-trace-table th { color: var(--muted); font-weight: 700; }
      .mat-edit-row { display: grid; grid-template-columns: 1.2fr 1.2fr 115px 90px auto; gap: 6px; margin-bottom: 6px; align-items: center; }
      @media (max-width: 680px) { .mat-edit-row { grid-template-columns: 1fr 1fr; } }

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
      .cal-ev.ev-CLOSED { background: #f1f5f9; border-color: #cbd5e1; color: #64748b; text-decoration: line-through; }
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

  /* ==================== 0.5 全站數字欄算式計算機（支援 9*10 -> 90，不依賴 eval） ==================== */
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

  /* ==================== 0.6 全站統一智慧搜尋下拉選單元件 ==================== */
  function matchMultiKeywords(haystack, query) {
    const tokens = String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return true;
    const h = String(haystack || '').toLowerCase();
    return tokens.every(t => h.includes(t));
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

  /* ==================== 0.7 本地日期、圖號料號、智慧批號連動與工具 ==================== */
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
    if (isClosed) return `<span class="badge badge-raw">已結案</span>`;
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

  /* ==================== 0.8 訂單用料與進貨批號 (FIFO) 自動展開 ＋ 手動修正 ==================== */
  function expandBomLeafRequirements(itemCode, targetQty, depth = 0, acc = {}) {
    if (!itemCode || targetQty <= 0 || depth > 8) return acc;
    const bom = S.boms && S.boms[itemCode];
    if (!bom || !Array.isArray(bom.steps) || bom.steps.length === 0) {
      acc[itemCode] = E.roundQty((acc[itemCode] || 0) + targetQty);
      return acc;
    }
    const steps = bom.steps.slice().sort((a, b) => (a.seq || 0) - (b.seq || 0));
    steps.forEach(st => {
      (st.inputs || []).forEach(inp => {
        const u = Number(inp.qtyPerUnit) || 0;
        if (inp.itemCode && u > 0) expandBomLeafRequirements(inp.itemCode, E.roundQty(targetQty * u), depth + 1, acc);
      });
    });
    return acc;
  }

  function getInboundLotsFifoForMaterial(matCode) {
    // 依進貨日期由舊到新（FIFO）彙整該原料所有進貨批號與目前剩餘可用量
    const lotDateMap = {};
    Object.values(S.transactions || {}).forEach(tx => {
      if (!tx || tx.status !== 'ACTIVE' || tx.txType !== 'INBOUND' || tx.itemCode !== matCode || !tx.lotNo) return;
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

    const list = Object.keys(combined)
      .filter(lotNo => combined[lotNo] > 0.0001)
      .map(lotNo => ({
        lotNo,
        inDate: lotDateMap[lotNo] || (lotNo === 'INIT' || lotNo === 'WH-INIT' ? '期初庫存' : '既有批號'),
        sortDate: lotDateMap[lotNo] || (lotNo === 'INIT' || lotNo === 'WH-INIT' ? '0000-00-00' : '9999-99-99'),
        qty: combined[lotNo]
      }));

    list.sort((a, b) => a.sortDate.localeCompare(b.sortDate) || a.lotNo.localeCompare(b.lotNo));
    return list;
  }

  function computeOrderMaterialFifo(sc) {
    if (!sc) return [];
    if (sc.manualOverride && Array.isArray(sc.materialBreakdown)) {
      return sc.materialBreakdown;
    }
    const reqMap = expandBomLeafRequirements(sc.itemCode, Number(sc.qty) || 0, 0, {});
    const rows = [];
    Object.keys(reqMap).sort().forEach(matCode => {
      const needQty = E.roundQty(reqMap[matCode]);
      const availLots = getInboundLotsFifoForMaterial(matCode);
      let remain = needQty;
      for (const l of availLots) {
        if (remain <= 0.0001) break;
        const take = E.roundQty(Math.min(l.qty, remain));
        rows.push({ itemCode: matCode, lotNo: l.lotNo, inDate: l.inDate, qty: take });
        remain = E.roundQty(remain - take);
      }
      if (remain > 0.0001) {
        rows.push({ itemCode: matCode, lotNo: '待補進貨批號', inDate: '--', qty: remain });
      }
    });
    return rows;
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
          預設依 BOM 與進貨日 <strong>先進先出 (FIFO)</strong> 自動生成；手動修正儲存後會鎖定保護，重跑 OPOR 同步也不會覆蓋。
        </div>
        <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
          <strong style="font-size:0.86rem;">原料型號 / 進貨批號 / 進貨日 / 用量</strong>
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
      if (!confirm('確定清除手動修正，改回系統自動依先進先出 (FIFO) 計算？')) return;
      const ts = serverNow(), logId = genId('LOGM'), qId = genId('QM');
      const logRec = { logId, action: 'SCHED_MAT_RESET', refTxId: schedId, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason: '還原用料批號為自動 FIFO', serverTime: ts };
      await commitMultiPath({
        [`public_view/schedules/${schedId}/materialBreakdown`]: null,
        [`public_view/schedules/${schedId}/manualOverride`]: false,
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
        const lotNo = rEl.querySelector('.wms-combo-input') ? rEl.querySelector('.mb-lot-slot .wms-combo-input').value.trim() : '';
        const inDate = rEl.querySelector('.mb-date').value.trim() || '--';
        const qty = E.roundQty(parseNumOrExpr(rEl.querySelector('.mb-qty').value, 0));
        if (itemCode && qty > 0) list.push({ itemCode, lotNo: lotNo || '未指定批號', inDate, qty });
      }
      const ts = serverNow(), logId = genId('LOGM'), qId = genId('QM');
      const logRec = { logId, action: 'SCHED_MAT_EDIT', refTxId: schedId, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason: `手動修正訂單用料批號（共 ${list.length} 筆）`, serverTime: ts };
      try {
        await commitMultiPath({
          [`public_view/schedules/${schedId}/materialBreakdown`]: list,
          [`public_view/schedules/${schedId}/manualOverride`]: true,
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

  /* ==================== 0.9 交庫房且到出貨日自動結案 ＋ 異常回報機制 ==================== */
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

    Object.values(S.schedules || {}).forEach(sc => {
      if (!sc || sc.status === 'CLOSED' || sc.status === 'AUTO_CLOSED' || sc.issueFlag) return;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(sc.dueDate || ''))) return;
      if (sc.dueDate > today) return;

      const qty = E.roundQty(Number(sc.qty) || 0);
      const shipped = E.roundQty(Number(sc.shippedQty) || 0);
      const toWh = getScheduleDeliveredToWhQty(sc.schedId);
      if (qty > 0 && (toWh + shipped) >= qty - 0.0001) {
        updates[`public_view/schedules/${sc.schedId}/status`] = 'AUTO_CLOSED';
        updates[`public_view/schedules/${sc.schedId}/autoClosedAt`] = ts;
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
        customerOrTarget: '', reason: `已交庫房且達出貨日自動結案：${closedNames.join('、')}`, serverTime: ts
      };
      updates[`private_console/audit_logs/${logId}`] = logRec;
      updates[`private_console/sync_queue/${qId}`] = logRec;
      updates['private_console/sync_flags/mirrorDirty'] = true;
      await commitMultiPath(updates);
      E.showToast(`✅ 已自動結案 ${closedNames.length} 筆（已交庫房且達出貨日）`, 'success');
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
          // 優先尋找同 PO+LINE+INVOICE 的舊排程沿用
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
            const prevAcc = schedShipAcc[matchedSchedId] != null ? schedShipAcc[matchedSchedId] : (Number(S.schedules[matchedSchedId].shippedQty) || 0);
            const nextShip = E.roundQty(prevAcc + r.qty);
            schedShipAcc[matchedSchedId] = nextShip;
            updates[`public_view/schedules/${matchedSchedId}/shippedQty`] = nextShip;
            if (nextShip >= Number(S.schedules[matchedSchedId].qty) && !S.schedules[matchedSchedId].issueFlag) {
              updates[`public_view/schedules/${matchedSchedId}/status`] = 'CLOSED';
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

  /* ==================== 1. Gmail 白名單驗證與原子寫入 ==================== */
  function applyAuthUi() {
    const isAuth = S.auth.isAuthorized, isAdmin = isAuth && S.auth.role === 'admin';
    document.getElementById('btn-login-console').classList.toggle('hidden', isAuth);
    document.getElementById('auth-user-box').classList.toggle('hidden', !isAuth);
    if (isAuth) {
      const badge = document.getElementById('auth-role-badge');
      badge.textContent = isAdmin ? '管理員' : '操作員';
      badge.classList.toggle('admin', isAdmin);
      document.getElementById('auth-user-alias').textContent = S.auth.alias || S.auth.email;
    }
    document.querySelectorAll('.console-only').forEach(el => el.classList.toggle('hidden', !isAuth));
    document.querySelectorAll('.admin-only').forEach(el => el.classList.toggle('hidden', !isAdmin));
    const bomMount = document.getElementById('console-bom-mount');
    if (bomMount) bomMount.classList.toggle('hidden', !isAdmin);

    if (!isAuth && ['field', 'ledger', 'admin'].includes(S.ui.activeTab)) E.setActiveTab('inventory');
    else if (!isAdmin && S.ui.activeTab === 'admin') E.setActiveTab('inventory');

    if (isAuth) { mountConsolePanels(); attachPrivateListeners(); checkAndAutoCloseSchedules(); }
    else { enhancePublicBomCards(); }
    renderPublicCalendar();
  }

  function attachPrivateListeners() {
    if (CState.listenersAttached) return;
    CState.listenersAttached = true;
    if (S.isDemoMode) {
      if (!Object.keys(CState.whitelist).length) CState.whitelist = { 'demo,admin@gmail,com': { email: 'demo.admin@gmail.com', alias: '管理員-展示', role: 'admin', active: true, addedAt: Date.now() } };
      renderAdminPanel();
      return;
    }
    ensureFirebaseRefs();
    if (!S.db) return;
    S.db.ref('private_console/audit_logs').limitToLast(200).on('value', snap => {
      CState.auditLogs = snap.val() || {};
      if (S.auth.role === 'admin' && CState.adminSubTab === 'audit') renderAdminPanel();
    });
    if (S.auth.role === 'admin') {
      S.db.ref('private_console/whitelist').on('value', snap => {
        CState.whitelist = snap.val() || {};
        if (CState.adminSubTab === 'whitelist') renderAdminPanel();
      });
    }
  }

  async function verifyWhitelistedUser(user) {
    if (!user || !user.email) { resetAuthState(); return; }
    const exactEmail = user.email, emailLower = exactEmail.trim().toLowerCase();
    if (S.auth.isAuthorized && S.auth.email.toLowerCase() === emailLower) return;
    if (CState.isVerifyingAuth) return;
    CState.isVerifyingAuth = true;
    ensureFirebaseRefs();
    const key = emailToKey(emailLower);
    try {
      const snap = await S.db.ref(`private_console/whitelist/${key}`).once('value');
      const rec = snap.val();
      if (rec && rec.active === true && (rec.role === 'admin' || rec.role === 'operator')) {
        S.auth = { user, isAuthorized: true, role: rec.role, alias: rec.alias || user.displayName || emailLower.split('@')[0], email: exactEmail };
        applyAuthUi();
        E.showToast(`已登入：${S.auth.alias}`, 'success');
      } else {
        if (S.authInstance) await S.authInstance.signOut();
        resetAuthState();
        alert(`帳號待管理員開通\nGmail：${exactEmail}`);
      }
    } catch (err) {
      if (S.authInstance) await S.authInstance.signOut();
      resetAuthState();
      E.showToast('驗證失敗：' + err.message, 'error');
    } finally { CState.isVerifyingAuth = false; }
  }

  function resetAuthState() {
    S.auth = { user: null, isAuthorized: false, role: 'public', alias: '', email: '' };
    CState.listenersAttached = false; CState.mounted = false;
    applyAuthUi();
  }

  async function handleLoginClick() {
    if (S.isDemoMode) {
      S.auth = { user: { email: 'demo.admin@gmail.com' }, isAuthorized: true, role: 'admin', alias: '管理員-展示', email: 'demo.admin@gmail.com' };
      applyAuthUi();
      return;
    }
    ensureFirebaseRefs();
    if (!S.authInstance) return E.showToast('Firebase Auth 尚未就緒', 'error');
    const provider = new firebase.auth.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    try {
      const result = await S.authInstance.signInWithPopup(provider);
      if (result && result.user) await verifyWhitelistedUser(result.user);
    } catch (err) {
      if (err.code === 'auth/popup-blocked') await S.authInstance.signInWithRedirect(provider);
      else if (err.code !== 'auth/popup-closed-by-user' && err.code !== 'auth/cancelled-popup-request') E.showToast('登入失敗：' + err.message, 'error');
    }
  }

  async function handleLogoutClick() {
    ensureFirebaseRefs();
    if (!S.isDemoMode && S.authInstance) await S.authInstance.signOut();
    resetAuthState();
    E.showToast('已登出');
  }

  async function commitMultiPath(updates) {
    if (S.isDemoMode) {
      Object.keys(updates).forEach(path => {
        const parts = path.split('/').filter(Boolean);
        const rootMap = { public_view: { items: S.items, boms: S.boms, transactions: S.transactions, schedules: S.schedules, meta: { processes: S.processes } }, private_console: { whitelist: CState.whitelist, audit_logs: CState.auditLogs, sync_queue: {}, sync_flags: {} } };
        let cur = rootMap;
        for (let i = 0; i < parts.length - 1; i++) { if (!cur[parts[i]] || typeof cur[parts[i]] !== 'object') cur[parts[i]] = {}; cur = cur[parts[i]]; }
        if (updates[path] === null) delete cur[parts[parts.length - 1]]; else cur[parts[parts.length - 1]] = updates[path];
      });
      E.recomputeAndRender();
      return;
    }
    ensureFirebaseRefs();
    await S.db.ref().update(updates);
  }

  /* ==================== 2. 公開出貨月曆（依各分批出貨日顯示）、7天提醒與詳情彈窗 ==================== */
  function enhanceInventorySpecDisplay() {
    const tbody = document.getElementById('inv-tbody');
    if (!tbody || !S.items) return;
    tbody.querySelectorAll('tr').forEach(tr => {
      const td = tr.querySelector('td');
      if (!td || td.querySelector('.spec-sub')) return;
      const strong = td.querySelector('strong');
      if (!strong) return;
      const it = S.items[strong.textContent.trim()];
      if (it && (it.drawingNo || it.partNo)) td.insertAdjacentHTML('beforeend', formatItemSpecHtml(it));
    });
  }

  function ensureCalendarShell() {
    if (!document.querySelector('.nav-tab[data-tab="calendar"]')) {
      const refNav = document.querySelector('.nav-tab[data-tab="readiness"]') || document.querySelector('.nav-tab');
      if (refNav && refNav.parentNode) {
        const btn = document.createElement('button');
        btn.type = 'button'; btn.className = 'nav-tab'; btn.dataset.tab = 'calendar'; btn.textContent = '📅 出貨月曆';
        btn.addEventListener('click', () => { E.setActiveTab('calendar'); renderPublicCalendar(); });
        refNav.parentNode.insertBefore(btn, refNav.nextSibling);
      }
    }
    if (!document.querySelector('.mnav-btn[data-tab="calendar"]')) {
      const refMnav = document.querySelector('.mnav-btn[data-tab="readiness"]');
      if (refMnav && refMnav.parentNode) {
        const mbtn = document.createElement('button');
        mbtn.type = 'button'; mbtn.className = 'mnav-btn'; mbtn.dataset.tab = 'calendar'; mbtn.innerHTML = '📅<span>月曆</span>';
        mbtn.addEventListener('click', () => { E.setActiveTab('calendar'); renderPublicCalendar(); });
        refMnav.parentNode.insertBefore(mbtn, refMnav.nextSibling);
      }
    }
    if (!document.getElementById('panel-calendar')) {
      const refPanel = document.getElementById('panel-readiness') || document.getElementById('panel-inventory');
      if (refPanel && refPanel.parentNode) {
        const sec = document.createElement('section');
        sec.id = 'panel-calendar'; sec.className = 'tab-panel';
        refPanel.parentNode.insertBefore(sec, refPanel.nextSibling);
      }
    }
    if (!document.getElementById('public-ship-reminder-bar')) {
      const firstPanel = document.getElementById('panel-inventory') || document.querySelector('.tab-panel');
      if (firstPanel && firstPanel.parentNode) {
        const bar = document.createElement('div');
        bar.id = 'public-ship-reminder-bar'; bar.className = 'hidden';
        firstPanel.parentNode.insertBefore(bar, firstPanel);
      }
    }
  }

  function getScheduleStatusPack(schedId) {
    const sc = S.schedules && S.schedules[schedId];
    if (!sc) return null;
    const readiness = (S.computed.readiness || []).find(r => r.schedId === schedId) || null;
    const qty = E.roundQty(Number(sc.qty) || 0);
    const shippedQty = E.roundQty(Number(sc.shippedQty) || 0);
    const toWhQty = getScheduleDeliveredToWhQty(schedId);
    const remaining = E.roundQty(Math.max(0, qty - shippedQty));
    const isIssue = Boolean(sc.issueFlag || sc.status === 'ISSUE');
    const isClosed = !isIssue && (sc.status === 'CLOSED' || sc.status === 'AUTO_CLOSED' || remaining <= 0.0001);
    const diffDays = diffDaysFromToday(sc.dueDate);

    let light = 'CLOSED', shortTag = sc.status === 'AUTO_CLOSED' ? '自動結案' : '結案';
    if (isIssue) {
      light = 'ISSUE'; shortTag = '有問題';
    } else if (!isClosed) {
      if (readiness) {
        light = readiness.light;
        shortTag = light === 'GREEN' ? '足夠' : (light === 'YELLOW' ? '風險' : `不足(${readiness.maxShippable})`);
      } else {
        const totalAvail = E.roundQty(((S.computed.whStock && S.computed.whStock[sc.itemCode]) || 0) + ((S.computed.stock && S.computed.stock[sc.itemCode]) || 0));
        light = totalAvail >= remaining ? 'GREEN' : 'RED';
        shortTag = light === 'GREEN' ? '足夠' : '不足';
      }
    }
    return { sc, orderNo: getOrderNo(sc), readiness, qty, shippedQty, toWhQty, remaining, isIssue, isClosed, diffDays, light, shortTag };
  }

  function getGroupedOrderPacks() {
    const map = {};
    Object.keys(S.schedules || {}).forEach(id => {
      const p = getScheduleStatusPack(id);
      if (!p) return;
      if (!map[p.orderNo]) map[p.orderNo] = [];
      map[p.orderNo].push(p);
    });
    return Object.keys(map).map(orderNo => {
      const lines = map[orderNo].sort((a, b) => String(a.sc.dueDate || '9999').localeCompare(String(b.sc.dueDate || '9999')) || (Number(a.sc.lineNo || a.sc.poLine) || 0) - (Number(b.sc.lineNo || b.sc.poLine) || 0));
      const openLines = lines.filter(l => !l.isClosed);
      const refLines = openLines.length ? openLines : lines;
      const dueDate = refLines.map(l => l.sc.dueDate || '9999-99-99').sort()[0];
      const priority = Math.min(...lines.map(l => Number(l.sc.priority) || 50));
      const orderDate = (lines.find(l => l.sc.orderDate) || {}).sc ? (lines.find(l => l.sc.orderDate).sc.orderDate || '') : '';
      const note = (lines.find(l => l.sc.note) || {}).sc ? (lines.find(l => l.sc.note).sc.note || '') : '';
      const totalQty = E.roundQty(lines.reduce((s, l) => s + l.qty, 0));
      const totalShipped = E.roundQty(lines.reduce((s, l) => s + l.shippedQty, 0));
      const totalRemaining = E.roundQty(lines.reduce((s, l) => s + l.remaining, 0));
      const hasIssue = lines.some(l => l.isIssue);
      const isClosed = !hasIssue && openLines.length === 0;
      const redCount = openLines.filter(l => l.light === 'RED').length;
      const yellowCount = openLines.filter(l => l.light === 'YELLOW').length;

      let light = 'CLOSED', shortTag = '結案';
      if (hasIssue) { light = 'ISSUE'; shortTag = '有問題'; }
      else if (!isClosed) {
        if (redCount > 0) { light = 'RED'; shortTag = lines.length === 1 ? openLines[0].shortTag : `${redCount}項不足`; }
        else if (yellowCount > 0) { light = 'YELLOW'; shortTag = lines.length === 1 ? '風險' : `${yellowCount}項風險`; }
        else { light = 'GREEN'; shortTag = lines.length === 1 ? '足夠' : '全足'; }
      }
      return { orderNo, orderDate, lines, openLines, dueDate, priority, note, totalQty, totalShipped, totalRemaining, hasIssue, isClosed, diffDays: diffDaysFromToday(dueDate), light, shortTag };
    }).sort((a, b) => String(a.dueDate || '9999').localeCompare(String(b.dueDate || '9999')) || a.priority - b.priority);
  }

  function getUpcomingSplitPacks() {
    return Object.keys(S.schedules || {})
      .map(id => getScheduleStatusPack(id))
      .filter(p => p && !p.isClosed && (p.isIssue || (p.diffDays !== null && p.diffDays <= 7)))
      .sort((a, b) => (b.isIssue - a.isIssue) || ((a.diffDays ?? 999) - (b.diffDays ?? 999)));
  }

  function renderGlobalReminderBanner() {
    ensureCalendarShell();
    const host = document.getElementById('public-ship-reminder-bar');
    if (!host) return;
    const upcoming = getUpcomingSplitPacks();
    if (!upcoming.length) { host.classList.add('hidden'); host.innerHTML = ''; return; }

    const issueCnt = upcoming.filter(p => p.isIssue).length;
    const overdueCnt = upcoming.filter(p => p.diffDays !== null && p.diffDays < 0).length;
    const lightIco = { GREEN: '🟢', YELLOW: '🟡', RED: '🔴', ISSUE: '⚠️', CLOSED: '⚪' };

    host.classList.remove('hidden');
    host.innerHTML = `
      <div class="ship-reminder-bar ${(overdueCnt > 0 || issueCnt > 0) ? 'has-overdue' : ''}">
        <div class="ship-reminder-head">
          <div>
            <strong>${issueCnt > 0 ? '🚨 出貨異常／7天內提醒' : (overdueCnt > 0 ? '🚨 逾期／7天內出貨提醒' : '🔔 7天內出貨提醒')}</strong>
            <span style="margin-left:6px; font-size:0.86rem;">共 <strong>${upcoming.length}</strong> 批${issueCnt ? `（⚠️異常 ${issueCnt} 批）` : ''}</span>
          </div>
          <div style="display:flex; gap:6px;">
            <button type="button" class="btn btn-primary btn-sm" id="btn-jump-calendar-top">📅 出貨月曆</button>
            <button type="button" class="btn btn-outline btn-sm" id="btn-toggle-rem-fold">${CState.reminderCollapsed ? '展開' : '收合'}</button>
          </div>
        </div>
        ${CState.reminderCollapsed ? '' : `
          <div class="ship-reminder-list">
            ${upcoming.map(p => {
              const dTxt = p.isIssue ? '有問題' : (p.diffDays < 0 ? `逾期${Math.abs(p.diffDays)}天` : (p.diffDays === 0 ? '今天' : `${p.diffDays}天後`));
              return `
                <button type="button" class="ship-reminder-pill light-${p.light}" data-open-sched="${E.escapeHtml(p.sc.schedId)}">
                  <span>${lightIco[p.light]}</span>
                  <strong>${E.escapeHtml(p.orderNo)}${p.sc.poLine ? '#' + E.escapeHtml(p.sc.poLine) : ''}</strong>
                  <span>${E.escapeHtml(p.sc.itemCode)}×${p.remaining}</span>
                  ${p.sc.invoiceNo ? `<span class="badge badge-raw">${E.escapeHtml(p.sc.invoiceNo)}</span>` : ''}
                  <span class="badge ${(p.isIssue || (p.diffDays !== null && p.diffDays <= 0)) ? 'badge-red' : 'badge-yellow'}">${dTxt}</span>
                </button>`;
            }).join('')}
          </div>`}
      </div>`;

    host.querySelector('#btn-jump-calendar-top').addEventListener('click', () => { E.setActiveTab('calendar'); renderPublicCalendar(); });
    host.querySelector('#btn-toggle-rem-fold').addEventListener('click', () => { CState.reminderCollapsed = !CState.reminderCollapsed; renderGlobalReminderBanner(); });
    host.querySelectorAll('[data-open-sched]').forEach(btn => btn.addEventListener('click', () => openOrderDetailModal(btn.dataset.openSched)));
  }

  function renderPublicCalendar() {
    ensureCalendarShell();
    const panel = document.getElementById('panel-calendar');
    if (!panel) return;

    const year = CState.calYear, month = CState.calMonth;
    const firstDay = new Date(year, month, 1);
    const gridStart = new Date(year, month, 1 - firstDay.getDay());
    const todayStr = localTodayStr(0);

    // 依每筆分批的實際出貨日 (dueDate) 獨立掛在月曆上（同 PO 不同出貨日各自顯示）
    const byDate = {};
    Object.keys(S.schedules || {}).forEach(id => {
      const p = getScheduleStatusPack(id);
      if (!p || (p.isClosed && !CState.calShowClosed)) return;
      const d = p.sc.dueDate || '';
      if (!byDate[d]) byDate[d] = [];
      byDate[d].push(p);
    });

    const cellsHtml = [];
    ['日', '一', '二', '三', '四', '五', '六'].forEach((lbl, i) => cellsHtml.push(`<div class="cal-dow ${i === 0 ? 'sun' : (i === 6 ? 'sat' : '')}">週${lbl}</div>`));
    const lightIco = { GREEN: '🟢', YELLOW: '🟡', RED: '🔴', ISSUE: '⚠️', CLOSED: '⚪' };

    for (let i = 0; i < 42; i++) {
      const cellDate = new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + i);
      const ymd = formatLocalYmd(cellDate);
      const isOtherMonth = cellDate.getMonth() !== month;
      const isToday = ymd === todayStr;
      const diff = diffDaysFromToday(ymd);
      const dayPacks = (byDate[ymd] || []).sort((a, b) => (b.isIssue - a.isIssue) || ((Number(a.sc.priority) || 50) - (Number(b.sc.priority) || 50)));
      const hasOpenInWeek = diff !== null && diff >= 0 && diff <= 7 && dayPacks.some(p => !p.isClosed);

      const evsHtml = dayPacks.map(p => {
        const bell = (!p.isClosed && !p.isIssue && p.diffDays !== null && p.diffDays <= 7) ? (p.diffDays < 0 ? '🚨' : '🔔') : '';
        const invSub = p.sc.invoiceNo ? `[${p.sc.invoiceNo}] ` : '';
        return `
          <button type="button" class="cal-ev ev-${p.light}" data-cal-sched="${E.escapeHtml(p.sc.schedId)}">
            <div class="cal-ev-top">
              <span>${lightIco[p.light]}${bell} ${E.escapeHtml(p.orderNo)}${p.sc.poLine ? '#' + E.escapeHtml(p.sc.poLine) : ''}</span>
              <span>${E.escapeHtml(p.shortTag)}</span>
            </div>
            <div class="cal-ev-sub">${E.escapeHtml(invSub)}${E.escapeHtml(p.sc.itemCode)}｜${p.remaining}/${p.qty}</div>
          </button>`;
      }).join('');

      cellsHtml.push(`
        <div class="cal-cell ${isOtherMonth ? 'other-month' : ''} ${isToday ? 'is-today' : ''} ${hasOpenInWeek && !isToday ? 'in-week-alert' : ''}">
          <div class="cal-day-head">
            <span class="cal-day-num">${isToday ? `今天 ${cellDate.getDate()}` : cellDate.getDate()}</span>
            ${hasOpenInWeek ? `<span class="cal-week-tag">7天內</span>` : ''}
          </div>
          ${evsHtml}
        </div>`);
    }

    const upcoming = getUpcomingSplitPacks();
    const isAdmin = S.auth.isAuthorized && S.auth.role === 'admin';

    panel.innerHTML = `
      <div class="panel-header">
        <h2>📅 出貨排程月曆</h2>
        ${isAdmin ? `<button type="button" class="btn btn-primary btn-sm" id="btn-cal-goto-admin-sched">＋ 管理排程</button>` : ''}
      </div>
      <div class="card" style="margin-bottom:14px;">
        <div class="cal-toolbar">
          <div class="cal-nav-group">
            <button type="button" class="btn btn-outline btn-sm" id="btn-cal-prev">◀</button>
            <div class="cal-month-title">${year} 年 ${month + 1} 月</div>
            <button type="button" class="btn btn-outline btn-sm" id="btn-cal-next">▶</button>
            <button type="button" class="btn btn-outline btn-sm" id="btn-cal-today">今天</button>
          </div>
          <div class="cal-legend">
            <span>🟢 足夠</span><span>🟡 風險</span><span>🔴 不足</span><span>⚠️ 異常</span><span>🔔 7天內</span>
            <label style="display:inline-flex; align-items:center; gap:5px; cursor:pointer; color:var(--text); font-weight:700;">
              <input type="checkbox" id="chk-cal-closed" ${CState.calShowClosed ? 'checked' : ''} /> 顯示結案
            </label>
          </div>
        </div>
        <div class="cal-grid-wrap"><div class="cal-grid">${cellsHtml.join('')}</div></div>
      </div>

      <div class="card">
        <h3 style="margin:0 0 8px;">🔔 7天內待出貨／異常清單（${upcoming.length} 批）</h3>
        ${upcoming.length === 0 ? `<div class="muted">目前無待處理出貨批。</div>` : `
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>PO#LINE / INV</th><th>出貨日</th><th>狀態</th><th>型號</th><th class="num">出貨數(欠)</th><th>評估</th><th></th></tr></thead>
              <tbody>
                ${upcoming.map(p => `
                  <tr>
                    <td><strong>${E.escapeHtml(p.orderNo)}${p.sc.poLine ? '#' + E.escapeHtml(p.sc.poLine) : ''}</strong>${p.sc.invoiceNo ? `<div class="muted">${E.escapeHtml(p.sc.invoiceNo)}</div>` : ''}</td>
                    <td><strong>${E.escapeHtml(p.sc.dueDate)}</strong></td>
                    <td>${formatCountdownBadge(p.sc.dueDate, p.isClosed, p.isIssue)}</td>
                    <td><strong>${E.escapeHtml(p.sc.itemCode)}</strong>${p.isIssue ? `<div style="color:var(--red); font-size:0.78rem;">⚠️ ${E.escapeHtml(p.sc.issueReason || '異常')}</div>` : ''}</td>
                    <td class="num">${p.qty}（欠 <strong>${p.remaining}</strong>）</td>
                    <td><span class="badge ${p.light === 'GREEN' ? 'badge-green' : (p.light === 'YELLOW' ? 'badge-yellow' : 'badge-red')}">${lightIco[p.light]} ${E.escapeHtml(p.shortTag)}</span></td>
                    <td><button type="button" class="btn btn-outline btn-sm" data-cal-sched="${E.escapeHtml(p.sc.schedId)}">🔍 狀況</button></td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>`}
      </div>`;

    panel.querySelector('#btn-cal-prev').addEventListener('click', () => { CState.calMonth--; if (CState.calMonth < 0) { CState.calMonth = 11; CState.calYear--; } renderPublicCalendar(); });
    panel.querySelector('#btn-cal-next').addEventListener('click', () => { CState.calMonth++; if (CState.calMonth > 11) { CState.calMonth = 0; CState.calYear++; } renderPublicCalendar(); });
    panel.querySelector('#btn-cal-today').addEventListener('click', () => { const t = new Date(); CState.calYear = t.getFullYear(); CState.calMonth = t.getMonth(); renderPublicCalendar(); });
    panel.querySelector('#chk-cal-closed').addEventListener('change', e => { CState.calShowClosed = e.target.checked; renderPublicCalendar(); });
    const gotoAdmin = panel.querySelector('#btn-cal-goto-admin-sched');
    if (gotoAdmin) gotoAdmin.addEventListener('click', () => { CState.adminSubTab = 'schedules'; E.setActiveTab('admin'); renderAdminPanel(); });
    panel.querySelectorAll('[data-cal-sched]').forEach(btn => btn.addEventListener('click', () => openOrderDetailModal(btn.dataset.calSched)));
  }

  function openOrderDetailModal(schedIdOrOrderNo) {
    const groups = getGroupedOrderPacks();
    let group = groups.find(g => g.lines.some(l => l.sc.schedId === schedIdOrOrderNo)) || groups.find(g => g.orderNo === schedIdOrOrderNo);
    if (!group) return E.showToast('找不到此筆排程', 'error');

    const lightIco = { GREEN: '🟢', YELLOW: '🟡', RED: '🔴', ISSUE: '⚠️', CLOSED: '⚪' };
    const isAuth = S.auth.isAuthorized, isAdmin = isAuth && S.auth.role === 'admin';

    const linesHtml = group.lines.map((p, idx) => {
      const item = S.items[p.sc.itemCode] || {};
      const whQty = E.roundQty((S.computed.whStock && S.computed.whStock[p.sc.itemCode]) || 0);
      const flQty = E.roundQty((S.computed.stock && S.computed.stock[p.sc.itemCode]) || 0);
      const pct = p.qty > 0 ? Math.min(100, Math.round((p.shippedQty / p.qty) * 100)) : 0;
      const shortKeys = p.readiness ? Object.keys(p.readiness.scrapShortages || {}) : [];
      const matRows = computeOrderMaterialFifo(p.sc);

      return `
        <div class="order-line-item-card light-${p.light}">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap;">
            <div>
              <span class="badge badge-blue">L${E.escapeHtml(p.sc.poLine || (idx + 1))}</span>
              <strong>${E.escapeHtml(p.sc.itemCode)}</strong>
              ${p.sc.invoiceNo ? `<span class="badge badge-raw">INV:${E.escapeHtml(p.sc.invoiceNo)}</span>` : ''}
              <span class="muted" style="font-size:0.8rem;">出貨日:${E.escapeHtml(p.sc.dueDate || '--')}</span>
            </div>
            <div style="display:flex; gap:5px; align-items:center;">
              <span class="badge ${p.light === 'GREEN' ? 'badge-green' : (p.light === 'YELLOW' ? 'badge-yellow' : (p.light === 'CLOSED' ? 'badge-raw' : 'badge-red'))}">
                ${lightIco[p.light]} ${E.escapeHtml(p.shortTag)}
              </span>
              ${isAuth ? `<button type="button" class="btn ${p.isIssue ? 'btn-warning' : 'btn-outline'} btn-sm" data-issue-sched="${E.escapeHtml(p.sc.schedId)}">${p.isIssue ? '解除異常' : '⚠️ 有問題'}</button>` : ''}
            </div>
          </div>

          ${formatItemSpecHtml({ drawingNo: p.sc.drawingNo || item.drawingNo, partNo: p.sc.partNo || item.partNo })}
          ${p.isIssue ? `<div class="warn-callout" style="margin:6px 0; padding:6px 10px;">⚠️ <strong>異常原因：</strong>${E.escapeHtml(p.sc.issueReason || '未填')}（回報人：${E.escapeHtml(p.sc.issueBy || '--')}）</div>` : ''}

          <div style="display:flex; justify-content:space-between; font-size:0.8rem; margin-top:6px;">
            <span>已出 <strong>${p.shippedQty}</strong> / 本批 <strong>${p.qty}</strong>${p.sc.poQty ? `（訂單總數 ${p.sc.poQty}）` : ''} ｜ 交庫房：<strong>${p.toWhQty}</strong></span>
            <span>欠 <strong>${p.remaining}</strong>（${pct}%）</span>
          </div>
          <div class="prog-track"><div class="prog-fill" style="width:${pct}%;"></div></div>

          <div class="detail-stat-grid">
            <div class="detail-stat-box"><div class="lbl">🏬 庫房</div><div class="val">${whQty}</div></div>
            <div class="detail-stat-box"><div class="lbl">🏭 現場</div><div class="val">${flQty}</div></div>
            <div class="detail-stat-box"><div class="lbl">📊 合計</div><div class="val">${E.roundQty(whQty + flQty)}</div></div>
          </div>

          ${shortKeys.length ? `<div class="warn-callout" style="margin:6px 0; padding:6px 10px; font-size:0.8rem;">缺料：${shortKeys.map(c => `${E.escapeHtml(c)} 缺 <strong>${p.readiness.scrapShortages[c]}</strong>`).join('、')}</div>` : ''}

          <div class="mat-trace-box">
            <div class="mat-trace-head">
              <div>
                <strong style="font-size:0.82rem;">🧾 本批用料與進貨批號</strong>
                <span class="badge ${p.sc.manualOverride ? 'badge-semi' : 'badge-blue'}">${p.sc.manualOverride ? '手動修正鎖定' : '自動 FIFO'}</span>
              </div>
              ${isAuth ? `<button type="button" class="btn btn-outline btn-sm" data-edit-mat="${E.escapeHtml(p.sc.schedId)}">✏️ 修正用料批號</button>` : ''}
            </div>
            ${matRows.length === 0 ? `<div class="muted" style="font-size:0.78rem;">尚無用料明細</div>` : `
              <table class="mat-trace-table">
                <thead><tr><th>原料型號</th><th>進貨批號</th><th>進貨日</th><th class="num">用量</th></tr></thead>
                <tbody>
                  ${matRows.map(m => `
                    <tr>
                      <td><strong>${E.escapeHtml(m.itemCode)}</strong></td>
                      <td><code>${E.escapeHtml(m.lotNo)}</code></td>
                      <td>${E.escapeHtml(m.inDate || '--')}</td>
                      <td class="num"><strong>${m.qty}</strong></td>
                    </tr>`).join('')}
                </tbody>
              </table>`}
          </div>
        </div>`;
    }).join('');

    const wrap = document.createElement('div');
    wrap.className = 'wms-modal-backdrop';
    wrap.innerHTML = `
      <div class="wms-modal wide">
        <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px;">
          <div>
            <h3 style="margin:0;">📋 訂單狀況：${E.escapeHtml(group.orderNo)}</h3>
            <div class="muted" style="margin-top:3px;">
              ${group.orderDate ? `接單日：<strong>${E.escapeHtml(group.orderDate)}</strong> ｜ ` : ''}共 <strong>${group.lines.length}</strong> 筆分批 ｜ P${group.priority}
            </div>
            ${group.note ? `<div class="muted">${E.escapeHtml(group.note)}</div>` : ''}
          </div>
          <button type="button" class="btn btn-outline btn-sm" id="sd-close-x">✕</button>
        </div>
        <div style="margin-top:10px;">${linesHtml}</div>
        <div class="wms-modal-actions">
          ${isAdmin ? `<button type="button" class="btn btn-primary" id="sd-admin-edit">✏️ 修改訂單</button>` : ''}
          <button type="button" class="btn btn-outline" id="sd-close-btn">關閉</button>
        </div>
      </div>`;

    document.body.appendChild(wrap);
    const close = () => wrap.remove();
    wrap.querySelector('#sd-close-x').addEventListener('click', close);
    wrap.querySelector('#sd-close-btn').addEventListener('click', close);
    wrap.addEventListener('click', e => { if (e.target === wrap) close(); });

    wrap.querySelectorAll('[data-issue-sched]').forEach(btn => {
      btn.addEventListener('click', async () => { close(); await handleReportOrResolveIssue(btn.dataset.issueSched); openOrderDetailModal(btn.dataset.issueSched); });
    });
    wrap.querySelectorAll('[data-edit-mat]').forEach(btn => {
      btn.addEventListener('click', () => { close(); openEditMaterialBreakdownModal(btn.dataset.editMat); });
    });
    const editBtn = wrap.querySelector('#sd-admin-edit');
    if (editBtn) editBtn.addEventListener('click', () => { close(); openEditOrderModal(group.orderNo); });
  }

  /* ==================== [第 2/3 段結束，請接著貼第 3/3 段] ==================== */
                     /* ==================== 4. 流水帳、管理員改日期與沖銷作廢 ==================== */
  function renderLedgerPanel() {
    const mount = document.getElementById('console-ledger-mount');
    if (!mount || !S.auth.isAuthorized) return;

    const chips = [
      { id: 'ALL', label: '全部' }, { id: 'ACTIVE', label: '有效' },
      { id: 'SCRAP', label: '含報廢' }, { id: 'ADJUST', label: '盤點' },
      { id: 'TRANSFER', label: '調撥' }, { id: 'VOIDED', label: '已作廢' },
      { id: 'REVERSAL', label: '沖銷單' }
    ];

    mount.innerHTML = `
      <div class="panel-header"><h2>交易流水帳</h2></div>
      <div class="filter-bar">
        <input type="text" id="ledger-search" class="input" placeholder="搜尋單號、型號、圖號、料號、批號、PO、INV..." value="${E.escapeHtml(CState.ledgerSearch)}" />
        <div class="chip-group" id="ledger-status-chips">
          ${chips.map(c => `<button type="button" class="chip ${CState.ledgerStatus === c.id ? 'active' : ''}" data-lstatus="${c.id}">${c.label}</button>`).join('')}
        </div>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>單號 / 日期</th><th>類型 / 庫別</th><th>型號 / 批號</th>
              <th class="num">良 / 廢 / 重</th><th>明細 / PO / INV</th><th>操作人</th><th>操作</th>
            </tr>
          </thead>
          <tbody id="ledger-tbody"></tbody>
        </table>
      </div>`;

    mount.querySelector('#ledger-search').addEventListener('input', e => { CState.ledgerSearch = e.target.value; renderLedgerTableBody(); });
    mount.querySelectorAll('[data-lstatus]').forEach(btn => {
      btn.addEventListener('click', () => {
        mount.querySelectorAll('[data-lstatus]').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        CState.ledgerStatus = btn.dataset.lstatus;
        renderLedgerTableBody();
      });
    });
    renderLedgerTableBody();
  }

  function renderLedgerTableBody() {
    const tbody = document.getElementById('ledger-tbody');
    if (!tbody) return;

    const kw = CState.ledgerSearch.trim().toLowerCase();
    const list = Object.values(S.transactions || {})
      .filter(Boolean)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .filter(tx => {
        const st = CState.ledgerStatus;
        if (st === 'ACTIVE' && (tx.status !== 'ACTIVE' || tx.txType === 'REVERSAL')) return false;
        if (st === 'SCRAP' && !(tx.status === 'ACTIVE' && tx.txType !== 'REVERSAL' && Number(tx.scrapQty) > 0)) return false;
        if (st === 'ADJUST' && tx.txType !== 'ADJUST') return false;
        if (st === 'TRANSFER' && tx.txType !== 'TRANSFER') return false;
        if (st === 'VOIDED' && tx.status !== 'VOIDED') return false;
        if (st === 'REVERSAL' && tx.txType !== 'REVERSAL') return false;
        if (!kw) return true;
        const it = S.items[tx.itemCode] || {};
        return [tx.txId, tx.itemCode, it.drawingNo, it.partNo, tx.lotNo, tx.processName, tx.operatorAlias, tx.txDate, tx.schedId, tx.poNumber, tx.invoiceNo, tx.orderTag, formatOrderTag(tx)]
          .join(' ').toLowerCase().includes(kw);
      });

    if (list.length === 0) {
      tbody.innerHTML = `<tr><td colspan="7" class="empty-state">無符合紀錄</td></tr>`;
      return;
    }

    const typeMap = { INBOUND: '進貨', TRANSFER: '調撥', WORKLOG: '報工', OUTBOUND: '出貨', ADJUST: '盤點', REVERSAL: '沖銷' };
    const isAdmin = S.auth.role === 'admin';

    tbody.innerHTML = list.map(tx => {
      const rowCls = tx.txType === 'REVERSAL' ? 'tx-reversal' : (tx.status === 'VOIDED' ? 'tx-voided' : '');
      const procTxt = tx.processName ? `站${tx.stepSeq} ${tx.processName}${tx.isRework ? '(重工)' : ''}` : '';
      const typeLabel = tx.txType === 'REVERSAL' ? `↩️ 沖銷(${typeMap[tx.reversalOfType] || tx.reversalOfType})` : (typeMap[tx.txType] || tx.txType);
      const flowTag = formatLocationFlow(tx);
      const ordTag = formatOrderTag(tx);
      const consumedTxt = Array.isArray(tx.consumedLots) && tx.consumedLots.length > 0 ? tx.consumedLots.map(c => `${c.itemCode}[${c.lotNo}]×${c.qty}`).join(', ') : '';
      const wipTxt = Array.isArray(tx.consumedWipLots) && tx.consumedWipLots.length > 0 ? tx.consumedWipLots.map(w => `[${w.lotNo}]×${w.qty}`).join(', ') : '';
      const refTxt = tx.refTxId ? `原單:${tx.refTxId}` : (tx.replacesTxId ? `重填:${tx.replacesTxId}` : '');

      const canVoid = tx.status === 'ACTIVE' && tx.txType !== 'REVERSAL';
      const actionHtml = canVoid
        ? `<div style="display:flex; gap:5px; flex-wrap:wrap;">
            ${isAdmin ? `<button type="button" class="btn btn-outline btn-sm" data-edit-date-id="${E.escapeHtml(tx.txId)}">📅 改日</button>` : ''}
            <button type="button" class="btn btn-outline btn-sm" data-void-id="${E.escapeHtml(tx.txId)}">作廢</button>
            <button type="button" class="btn btn-warning btn-sm" data-refill-id="${E.escapeHtml(tx.txId)}">重填</button>
          </div>`
        : `<span class="badge ${tx.txType === 'REVERSAL' ? 'badge-red' : 'badge-raw'}">${tx.txType === 'REVERSAL' ? '沖銷' : '作廢'}</span>`;

      return `
        <tr class="${rowCls}">
          <td><strong>${E.escapeHtml(tx.txId)}</strong><div class="muted">${E.escapeHtml(tx.txDate)}</div></td>
          <td><strong>${E.escapeHtml(typeLabel)}</strong> <span class="badge badge-blue">${E.escapeHtml(flowTag)}</span><div class="muted">${E.escapeHtml(procTxt)}</div></td>
          <td><strong>${E.escapeHtml(tx.itemCode)}</strong><div><code>${E.escapeHtml(tx.lotNo || '--')}</code></div></td>
          <td class="num"><strong>${tx.goodQty}</strong> / <span style="${Number(tx.scrapQty) > 0 ? 'color:var(--red); font-weight:700;' : ''}">${tx.scrapQty || 0}</span> / ${tx.reworkQty || 0}</td>
          <td style="font-size:0.8rem;">
            ${ordTag ? `<div><span class="badge badge-semi">${E.escapeHtml(ordTag)}</span></div>` : ''}
            ${wipTxt ? `<div>WIP:${E.escapeHtml(wipTxt)}</div>` : ''}
            ${consumedTxt ? `<div>耗料:${E.escapeHtml(consumedTxt)}</div>` : ''}
            ${refTxt ? `<div class="muted">${E.escapeHtml(refTxt)}</div>` : ''}
          </td>
          <td>${E.escapeHtml(tx.operatorAlias || '--')}</td>
          <td>${actionHtml}</td>
        </tr>`;
    }).join('');

    tbody.querySelectorAll('[data-edit-date-id]').forEach(btn => btn.addEventListener('click', () => openEditTxDateModal(btn.dataset.editDateId)));
    tbody.querySelectorAll('[data-void-id]').forEach(btn => btn.addEventListener('click', () => executeVoidFlow(btn.dataset.voidId, false)));
    tbody.querySelectorAll('[data-refill-id]').forEach(btn => btn.addEventListener('click', () => executeVoidFlow(btn.dataset.refillId, true)));
  }

  function openEditTxDateModal(txId) {
    if (S.auth.role !== 'admin') return E.showToast('僅限管理員修改日期', 'error');
    const orig = S.transactions[txId];
    if (!orig || orig.status !== 'ACTIVE' || orig.txType === 'REVERSAL') return E.showToast('此單據不可修改', 'error');

    const wrap = document.createElement('div');
    wrap.className = 'wms-modal-backdrop';
    wrap.innerHTML = `
      <div class="wms-modal">
        <h3>📅 修改日期：${E.escapeHtml(txId)}</h3>
        <p class="muted">型號 <strong>${E.escapeHtml(orig.itemCode)}</strong> ｜ 批號 <code>${E.escapeHtml(orig.lotNo || '--')}</code> ｜ 數量 ${orig.goodQty}</p>
        <form id="form-edit-tx-date">
          <div class="form-row-2">
            <div><label>原日期</label><input type="text" class="input" value="${E.escapeHtml(orig.txDate || '')}" disabled /></div>
            <div><label>新日期</label><input type="date" id="ed-tx-date" class="input" required value="${E.escapeHtml(orig.txDate || localTodayStr(0))}" /></div>
          </div>
          <div class="form-row"><label>原因（必填）</label><input type="text" id="ed-tx-reason" class="input" required placeholder="例如：進貨日更正" /></div>
          <div class="wms-modal-actions">
            <button type="button" class="btn btn-outline" id="ed-tx-cancel">取消</button>
            <button type="submit" class="btn btn-primary">💾 確認修改</button>
          </div>
        </form>
      </div>`;
    document.body.appendChild(wrap);
    wrap.querySelector('#ed-tx-date').focus();

    wrap.querySelector('#ed-tx-cancel').addEventListener('click', () => wrap.remove());
    wrap.querySelector('#form-edit-tx-date').addEventListener('submit', async e => {
      e.preventDefault();
      const newDate = wrap.querySelector('#ed-tx-date').value.trim();
      const reason = wrap.querySelector('#ed-tx-reason').value.trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(newDate)) return E.showToast('日期格式不正確', 'error');
      if (newDate === orig.txDate) return E.showToast('日期未變更', 'error');
      if (!reason) return E.showToast('請填寫原因', 'error');

      const ts = serverNow(), logId = genId('LOGDT'), qId = genId('QDT');
      const logRec = {
        logId, action: 'TX_DATE_EDIT', refTxId: orig.txId,
        oldDate: orig.txDate || '', newDate,
        operatorEmail: S.auth.email, operatorAlias: S.auth.alias,
        customerOrTarget: '', reason: `${orig.txDate || '--'} ➔ ${newDate}（${reason}）`, serverTime: ts
      };

      try {
        await commitMultiPath({
          [`public_view/transactions/${orig.txId}/txDate`]: newDate,
          [`private_console/audit_logs/${logId}`]: logRec,
          [`private_console/sync_queue/${qId}`]: logRec,
          'private_console/sync_flags/mirrorDirty': true
        });
        wrap.remove();
        E.showToast(`已改為 ${newDate}`, 'success');
      } catch (err) {
        E.showToast('修改失敗（請確認 Firebase 已發布新版規則）：' + err.message, 'error');
      }
    });
  }

  function checkDownstreamConsumption(origTx) {
    if (!origTx || !origTx.lotNo) return 0;
    const isSupplyTx = origTx.txType === 'INBOUND' || origTx.txType === 'TRANSFER' || (origTx.txType === 'WORKLOG' && origTx.isFinalStep);
    if (!isSupplyTx) return 0;

    const targetLoc = origTx.location || 'FLOOR';
    let downstreamUsed = 0;
    Object.values(S.transactions || {}).forEach(t => {
      if (!t || t.status !== 'ACTIVE' || t.txType === 'REVERSAL' || t.txId === origTx.txId) return;
      if (t.txType === 'OUTBOUND' && (t.location || 'FLOOR') === targetLoc && t.itemCode === origTx.itemCode && t.lotNo === origTx.lotNo) downstreamUsed += Number(t.goodQty) || 0;
      if (t.txType === 'TRANSFER' && t.itemCode === origTx.itemCode && t.lotNo === origTx.lotNo) {
        if (targetLoc === 'WH' && t.transferDir === 'WH_TO_FLOOR') downstreamUsed += Number(t.goodQty) || 0;
        if (targetLoc === 'FLOOR' && t.transferDir === 'FLOOR_TO_WH') downstreamUsed += Number(t.goodQty) || 0;
      }
      if (targetLoc === 'FLOOR' && Array.isArray(t.consumedLots)) {
        t.consumedLots.forEach(c => { if (c.itemCode === origTx.itemCode && c.lotNo === origTx.lotNo) downstreamUsed += Number(c.qty) || 0; });
      }
    });
    return E.roundQty(downstreamUsed);
  }

  async function executeVoidFlow(origTxId, isRefill) {
    const orig = S.transactions[origTxId];
    if (!orig || orig.status !== 'ACTIVE' || orig.txType === 'REVERSAL') return E.showToast('不可作廢', 'error');

    const downstreamUsed = checkDownstreamConsumption(orig);
    let warningHtml = '';
    if (downstreamUsed > 0) {
      const lotMap = (orig.location === 'WH') ? S.computed.whLots : S.computed.lots;
      const currentRemain = E.roundQty((lotMap && lotMap[`${orig.itemCode}||${orig.lotNo}`]) || 0);
      const afterRemain = E.roundQty(currentRemain - (Number(orig.goodQty) || 0));
      warningHtml = `⚠️ 批號 <code>${E.escapeHtml(orig.lotNo)}</code> 已被後續使用 <strong>${downstreamUsed}</strong>；作廢後餘量將變為 <strong>${afterRemain}</strong>。`;
    }

    const reason = await openReasonModal({
      title: isRefill ? `♻️ 作廢重填：${origTxId}` : `🗑️ 確認作廢：${origTxId}`,
      message: `${orig.itemCode}（${formatLocationFlow(orig)}｜批號 ${orig.lotNo || '--'}）數量 ${orig.goodQty}`,
      warningHtml, placeholder: '輸入原因', confirmText: isRefill ? '作廢並重填' : '確認作廢'
    });
    if (!reason) return;

    const ts = serverNow();
    const revTxId = genId('REV'), logVoidId = genId('LOGV'), logRevId = genId('LOGR'), qVoidId = genId('QV'), qRevId = genId('QR');
    const revTx = {
      txId: revTxId, txType: 'REVERSAL', reversalOfType: orig.txType, refTxId: orig.txId,
      location: orig.location || 'FLOOR', transferDir: orig.transferDir || '', schedId: orig.schedId || '', orderTag: orig.orderTag || '',
      poNumber: orig.poNumber || '', poLine: orig.poLine || '', invoiceNo: orig.invoiceNo || '',
      status: 'ACTIVE', txDate: localTodayStr(0), itemCode: orig.itemCode,
      stepSeq: orig.stepSeq || null, prevStepSeq: orig.prevStepSeq || null, processName: orig.processName || '',
      isFinalStep: Boolean(orig.isFinalStep), isRework: Boolean(orig.isRework),
      goodQty: E.roundQty(-(Number(orig.goodQty) || 0)), scrapQty: E.roundQty(-(Number(orig.scrapQty) || 0)), reworkQty: E.roundQty(-(Number(orig.reworkQty) || 0)),
      lotNo: orig.lotNo || '',
      consumedLots: Array.isArray(orig.consumedLots) ? orig.consumedLots.map(c => ({ itemCode: c.itemCode, lotNo: c.lotNo, qty: E.roundQty(-(Number(c.qty) || 0)) })) : [],
      consumedWipLots: Array.isArray(orig.consumedWipLots) ? orig.consumedWipLots.map(w => ({ lotNo: w.lotNo, qty: E.roundQty(-(Number(w.qty) || 0)) })) : [],
      operatorAlias: S.auth.alias, createdAt: ts
    };

    const updates = {
      [`public_view/transactions/${orig.txId}/status`]: 'VOIDED',
      [`public_view/transactions/${revTxId}`]: revTx,
      [`private_console/audit_logs/${logVoidId}`]: { logId: logVoidId, action: 'TX_VOID', refTxId: orig.txId, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason, serverTime: ts },
      [`private_console/audit_logs/${logRevId}`]: { logId: logRevId, action: 'TX_REVERSAL', refTxId: revTxId, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason: `沖銷 ${orig.txId}：${reason}`, serverTime: ts },
      [`private_console/sync_queue/${qVoidId}`]: { logId: logVoidId, action: 'TX_VOID', refTxId: orig.txId, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason, serverTime: ts },
      [`private_console/sync_queue/${qRevId}`]: { logId: logRevId, action: 'TX_REVERSAL', refTxId: revTxId, tx: revTx, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason: `沖銷 ${orig.txId}：${reason}`, serverTime: ts },
      'private_console/sync_flags/mirrorDirty': true
    };

    if (orig.txType === 'OUTBOUND' && orig.schedId && S.schedules[orig.schedId]) {
      const sc = S.schedules[orig.schedId];
      const backShipped = E.roundQty(Math.max(0, (Number(sc.shippedQty) || 0) - (Number(orig.goodQty) || 0)));
      updates[`public_view/schedules/${orig.schedId}/shippedQty`] = backShipped;
      if (backShipped < Number(sc.qty) && !sc.issueFlag) updates[`public_view/schedules/${orig.schedId}/status`] = 'OPEN';
    }

    try {
      await commitMultiPath(updates);
      E.showToast(`已作廢並產生沖銷單 ${revTxId}`, 'success');
      if (isRefill) {
        CState.fieldType = orig.txType;
        CState.replacesTxId = orig.txId;
        E.setActiveTab('field');
        renderFieldPanel({
          txDate: orig.txDate, location: orig.location || 'FLOOR', transferDir: orig.transferDir || 'WH_TO_FLOOR',
          itemCode: orig.itemCode, stepSeq: orig.stepSeq, isRework: orig.isRework,
          goodQty: orig.goodQty, scrapQty: orig.scrapQty, reworkQty: orig.reworkQty,
          lotNo: orig.lotNo, schedId: orig.schedId, orderTag: orig.orderTag,
          poNumber: orig.poNumber || '', poLine: orig.poLine || '', invoiceNo: orig.invoiceNo || '',
          consumedLots: orig.consumedLots, consumedWipLots: orig.consumedWipLots, reason: `重填 ${orig.txId}`
        });
      }
    } catch (err) { E.showToast('作廢失敗：' + err.message, 'error'); }
  }

  /* ==================== 5. 積木式多階製程 BOM 編輯器 ==================== */
  async function handleBomResetV1(outCode) {
    const bom = S.boms && S.boms[outCode];
    if (!bom || (Number(bom.version) || 1) <= 1) return;
    if (!confirm(`確定將「${outCode}」版次從 v${bom.version} 重設回 v1？`)) return;

    try {
      const ts = serverNow(), logId = genId('LOGBV'), qId = genId('QBV');
      const logRec = { logId, action: 'BOM_VERSION_RESET', refTxId: outCode, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason: `版次 v${bom.version} ➔ v1`, serverTime: ts };
      await commitMultiPath({ [`public_view/boms/${outCode}/version`]: 1, [`private_console/audit_logs/${logId}`]: logRec, [`private_console/sync_queue/${qId}`]: logRec, 'private_console/sync_flags/mirrorDirty': true });
      if (CState.bomDraft && CState.bomDraft.outCode === outCode) { CState.bomDraft.version = 1; renderBomEditorWorkspace(); }
      enhancePublicBomCards();
      E.showToast(`「${outCode}」已歸回 v1`, 'success');
    } catch (err) { E.showToast('重設失敗：' + err.message, 'error'); }
  }

  function injectBomCardButtons() {
    const box = document.getElementById('public-bom-viewer');
    if (!box) return;
    if (!S.auth.isAuthorized || S.auth.role !== 'admin') {
      box.querySelectorAll('.bom-card-admin-bar').forEach(el => el.remove());
      return;
    }

    const bomKeys = Object.keys(S.boms || {}).sort();
    const cards = Array.from(box.children).filter(el => el.classList && el.classList.contains('card'));
    cards.forEach((card, idx) => {
      if (card.querySelector('.bom-card-admin-bar')) return;
      const h3 = card.querySelector('h3');
      let outCode = '';
      if (h3) {
        const candidate = h3.textContent.trim().split(' — ')[0].trim();
        if (S.boms && S.boms[candidate]) outCode = candidate;
      }
      if (!outCode) outCode = bomKeys[idx];
      if (!outCode || !S.boms[outCode]) return;

      const ver = Number(S.boms[outCode].version) || 1;
      const bar = document.createElement('div');
      bar.className = 'bom-card-admin-bar';
      bar.innerHTML = `
        ${ver > 1 ? `<button type="button" class="btn btn-outline btn-sm" data-reset-v1="${E.escapeHtml(outCode)}">↺ 歸回 v1</button>` : ''}
        <button type="button" class="btn btn-outline btn-sm" data-card-edit-bom="${E.escapeHtml(outCode)}">✏️ 修改</button>
        <button type="button" class="btn btn-danger btn-sm" data-card-del-bom="${E.escapeHtml(outCode)}">🗑️ 刪除</button>`;

      const resetBtn = bar.querySelector('[data-reset-v1]');
      if (resetBtn) resetBtn.addEventListener('click', () => handleBomResetV1(outCode));
      bar.querySelector('[data-card-edit-bom]').addEventListener('click', () => {
        CState.selectedBomPickCode = outCode;
        openBomDraftFor(outCode);
        const studio = document.getElementById('console-bom-mount');
        if (studio) studio.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
      bar.querySelector('[data-card-del-bom]').addEventListener('click', () => handleBomDelete(outCode));
      card.appendChild(bar);
    });
  }

  function enhancePublicBomCards() {
    const box = document.getElementById('public-bom-viewer');
    if (!box) return;
    if (!CState.bomObserver) {
      CState.bomObserver = new MutationObserver(() => {
        if (S.auth.isAuthorized && S.auth.role === 'admin') injectBomCardButtons();
      });
      CState.bomObserver.observe(box, { childList: true });
    }
    injectBomCardButtons();
  }

  function renderBomEditorContainer() {
    const mount = document.getElementById('console-bom-mount');
    if (!mount || S.auth.role !== 'admin') return;
    if (CState.bomEditorOpen && CState.bomDraft && mount.querySelector('#bom-editor-body')) { renderBomLivePreview(); return; }

    const codeSet = new Set([
      ...Object.keys(S.boms || {}),
      ...Object.keys(S.items || {}).filter(c => S.items[c] && S.items[c].type !== 'RAW' && !S.items[c].archived)
    ]);
    const pickCodes = Array.from(codeSet).sort();
    const pickerOptions = pickCodes.map(c => {
      const it = S.items[c];
      const name = (it && it.name) || '';
      const hasBom = Boolean(S.boms[c]);
      const badge = hasBom ? '已建BOM' : (it ? it.type : '未建檔');
      return {
        value: c, label: c, sub: (name && name !== c) ? ` — ${name}` : '',
        display: `${c}${name && name !== c ? ' — ' + name : ''} (${hasBom ? '已建BOM' : '未建'})`,
        badge, badgeCls: hasBom ? 'badge-green' : 'badge-raw',
        searchText: `${c} ${name} ${(it && it.drawingNo) || ''} ${(it && it.partNo) || ''} ${badge}`.toLowerCase()
      };
    });

    mount.innerHTML = `
      <div class="card bom-studio">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap;">
          <h3 style="margin:0;">🧩 BOM 編輯器</h3>
          <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap; flex:1; justify-content:flex-end; min-width:260px;">
            <div id="bom-picker-combo" style="min-width:220px; max-width:340px; flex:1;"></div>
            <button type="button" class="btn btn-primary btn-sm" id="btn-open-bom-editor">✏️ 編輯</button>
          </div>
        </div>
        <div id="bom-editor-body" class="${CState.bomEditorOpen ? '' : 'hidden'}"></div>
      </div>`;

    mountSearchCombo(mount.querySelector('#bom-picker-combo'), {
      options: pickerOptions, value: CState.selectedBomPickCode,
      placeholder: '🔍 搜尋型號/圖號/料號...',
      onChange: (val) => { CState.selectedBomPickCode = val; }
    });
    mount.querySelector('#btn-open-bom-editor').addEventListener('click', () => {
      const code = CState.selectedBomPickCode || pickCodes[0];
      if (!code) return E.showToast('請先建立 SEMI 或 FG 料號', 'error');
      openBomDraftFor(code);
    });
    if (CState.bomEditorOpen && CState.bomDraft) renderBomEditorWorkspace();
  }

  function openBomDraftFor(outCode) {
    const existing = S.boms[outCode];
    if (existing) {
      CState.bomDraft = JSON.parse(JSON.stringify(existing));
      CState.bomDraft.steps = (CState.bomDraft.steps || []).sort((a, b) => (a.seq || 0) - (b.seq || 0));
    } else {
      CState.bomDraft = { outCode, pattern: 'SINGLE_PROCESS', version: 0, steps: [{ seq: 10, processName: getDefaultProc(0), scrapRate: 0.02, isOutsourced: false, inheritLot: true, inputs: [] }] };
    }
    CState.bomEditorOpen = true;
    renderBomEditorWorkspace();
  }

  function getDefaultProc(idx) {
    const list = S.processes.length ? S.processes.map(p => p.name) : ['研磨', '雷雕', '清潔', '組裝', '品檢包裝'];
    return list[idx % list.length];
  }

  function applyBomTemplate(pattern) {
    if (!CState.bomDraft) return;
    const activeCodes = Object.keys(S.items).filter(c => !S.items[c].archived && c !== CState.bomDraft.outCode);
    const rawFirst = activeCodes.find(c => S.items[c].type === 'RAW') || '';
    const semiList = activeCodes.filter(c => S.items[c].type === 'SEMI');

    CState.bomDraft.pattern = pattern;
    if (pattern === 'SINGLE_PROCESS') {
      CState.bomDraft.steps = [
        { seq: 10, processName: '研磨', scrapRate: 0.03, isOutsourced: false, inheritLot: true, inputs: rawFirst ? [{ itemCode: rawFirst, qtyPerUnit: 1 }] : [] },
        { seq: 20, processName: '清潔', scrapRate: 0.01, isOutsourced: false, inheritLot: true, inputs: [] }
      ];
    } else if (pattern === 'DIRECT_ASSEMBLY') {
      const twoMats = activeCodes.filter(c => S.items[c].type !== 'FG').slice(0, 2);
      CState.bomDraft.steps = [{ seq: 10, processName: '組裝', scrapRate: 0.02, isOutsourced: false, inheritLot: false, inputs: twoMats.map(c => ({ itemCode: c, qtyPerUnit: 1 })) }];
    } else {
      const mixInputs = [...semiList.slice(0, 2).map(c => ({ itemCode: c, qtyPerUnit: 2 })), ...(rawFirst ? [{ itemCode: rawFirst, qtyPerUnit: 1 }] : [])];
      CState.bomDraft.steps = [
        { seq: 10, processName: '組裝', scrapRate: 0.02, isOutsourced: false, inheritLot: false, inputs: mixInputs },
        { seq: 20, processName: '品檢包裝', scrapRate: 0.01, isOutsourced: false, inheritLot: true, inputs: [] }
      ];
    }
    renderBomEditorWorkspace();
  }

  function buildMaterialSearchOptions(outCode, extraCodes = []) {
    const codeSet = new Set([
      ...Object.keys(S.items || {}).filter(c => c !== outCode && S.items[c] && !S.items[c].archived),
      ...extraCodes.filter(c => c && c !== outCode)
    ]);
    return Array.from(codeSet).sort().map(c => {
      const it = S.items[c];
      const name = (it && it.name) || '';
      const type = (it && it.type) || '未建檔';
      return {
        value: c, label: c, sub: (name && name !== c) ? ` — ${name}` : '',
        display: `${c}${name && name !== c ? ' — ' + name : ''}${formatItemSpecInline(it)} (${type})`,
        badge: type, badgeCls: type === 'FG' ? 'badge-fg' : (type === 'SEMI' ? 'badge-semi' : 'badge-raw'),
        searchText: `${c} ${name} ${(it && it.drawingNo) || ''} ${(it && it.partNo) || ''} ${type}`.toLowerCase()
      };
    });
  }

  function renderBomEditorWorkspace() {
    const body = document.getElementById('bom-editor-body');
    const draft = CState.bomDraft;
    if (!body || !draft) return;
    body.classList.remove('hidden');

    const procNames = Array.from(new Set([...(S.processes || []).map(p => p.name), ...draft.steps.map(s => s.processName), '研磨', '雷雕', '清潔', '表面處理', '組裝', '品檢包裝']));
    const matOptions = buildMaterialSearchOptions(draft.outCode, draft.steps.flatMap(st => (st.inputs || []).map(i => i.itemCode)));
    const hasSavedBom = Boolean(S.boms[draft.outCode]);

    body.innerHTML = `
      <hr style="border:none; border-top:1px solid var(--border); margin:12px 0;" />
      <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap;">
        <div><strong>${E.escapeHtml(draft.outCode)}</strong> <span class="badge badge-blue">v${draft.version || 0}</span></div>
        <div class="chip-group">
          <button type="button" class="chip ${draft.pattern === 'SINGLE_PROCESS' ? 'active' : ''}" data-tpl="SINGLE_PROCESS">單料多站</button>
          <button type="button" class="chip ${draft.pattern === 'DIRECT_ASSEMBLY' ? 'active' : ''}" data-tpl="DIRECT_ASSEMBLY">直接組裝</button>
          <button type="button" class="chip ${draft.pattern === 'MULTI_SEMI' ? 'active' : ''}" data-tpl="MULTI_SEMI">複合組裝</button>
        </div>
      </div>
      <div class="bom-studio-grid">
        <div>
          <div id="bom-steps-list">
            ${draft.steps.map((st, sIdx) => `
              <div class="step-editor-card" data-step-idx="${sIdx}">
                <div class="step-editor-top">
                  <div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;">
                    <span class="badge badge-semi">站 ${st.seq}</span>
                    ${sIdx === draft.steps.length - 1 ? `<span class="badge badge-green">完工站</span>` : ''}
                  </div>
                  <div style="display:flex; gap:4px;">
                    <button type="button" class="btn btn-outline btn-sm" data-move-up="${sIdx}" ${sIdx === 0 ? 'disabled' : ''}>↑</button>
                    <button type="button" class="btn btn-outline btn-sm" data-move-down="${sIdx}" ${sIdx === draft.steps.length - 1 ? 'disabled' : ''}>↓</button>
                    <button type="button" class="btn btn-danger btn-sm" data-del-step="${sIdx}" ${draft.steps.length <= 1 ? 'disabled' : ''}>刪站</button>
                  </div>
                </div>
                <div class="form-row-2" style="grid-template-columns: 1.4fr 1fr;">
                  <div>
                    <label>製程</label>
                    <select class="input st-proc" data-sidx="${sIdx}">
                      ${procNames.map(p => `<option value="${E.escapeHtml(p)}" ${p === st.processName ? 'selected' : ''}>${E.escapeHtml(p)}</option>`).join('')}
                    </select>
                  </div>
                  <div><label>不良率(%)</label><input type="number" class="input st-scrap" data-sidx="${sIdx}" min="0" max="90" step="0.5" value="${E.roundQty((Number(st.scrapRate) || 0) * 100)}" /></div>
                </div>
                <div style="display:flex; gap:14px; flex-wrap:wrap; margin-bottom:8px; font-size:0.84rem;">
                  <label style="display:flex; align-items:center; gap:5px; cursor:pointer;"><input type="checkbox" class="st-out" data-sidx="${sIdx}" ${st.isOutsourced ? 'checked' : ''} /> 委外站</label>
                  <label style="display:flex; align-items:center; gap:5px; cursor:pointer;"><input type="checkbox" class="st-inherit" data-sidx="${sIdx}" ${st.inheritLot ? 'checked' : ''} /> 沿用前批號</label>
                </div>
                <div>
                  <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
                    <label style="margin:0; font-size:0.82rem; font-weight:700; color:var(--muted);">投入材料</label>
                    <button type="button" class="btn btn-outline btn-sm" data-add-inp="${sIdx}">＋ 投入料</button>
                  </div>
                  ${(st.inputs || []).length === 0
                    ? `<div class="muted" style="font-size:0.82rem;">${sIdx === 0 ? '⚠️ 請新增投入材料' : '（承接上站產出）'}</div>`
                    : (st.inputs || []).map((inp, iIdx) => `
                        <div class="bom-inp-row">
                          <div class="inp-combo-slot" data-sidx="${sIdx}" data-iidx="${iIdx}" data-cur="${E.escapeHtml(inp.itemCode || '')}"></div>
                          <input type="number" class="input inp-qty" data-sidx="${sIdx}" data-iidx="${iIdx}" step="0.0001" min="0.0001" value="${inp.qtyPerUnit}" placeholder="用量" />
                          <button type="button" class="btn btn-outline btn-sm" data-del-inp="${sIdx}:${iIdx}">✕</button>
                        </div>`).join('')}
                </div>
              </div>`).join('')}
          </div>
          <div style="display:flex; gap:8px; flex-wrap:wrap; margin-top:10px;">
            <button type="button" class="btn btn-outline" id="btn-bom-add-step">＋ 新增站別</button>
            <button type="button" class="btn btn-success" id="btn-bom-save">💾 儲存配方</button>
            ${hasSavedBom && (Number(draft.version) || 1) > 1 ? `<button type="button" class="btn btn-outline" id="btn-bom-reset-v1">↺ 歸回 v1</button>` : ''}
            ${hasSavedBom ? `<button type="button" class="btn btn-danger" id="btn-bom-delete-cur">🗑️ 刪除</button>` : ''}
            <button type="button" class="btn btn-outline" id="btn-bom-close">關閉</button>
          </div>
        </div>
        <div class="bom-preview-box" id="bom-live-preview"></div>
      </div>`;

    body.querySelectorAll('.inp-combo-slot').forEach(slot => {
      const sIdx = Number(slot.dataset.sidx), iIdx = Number(slot.dataset.iidx);
      mountSearchCombo(slot, {
        options: matOptions, value: slot.dataset.cur, placeholder: '🔍 搜尋型號/圖號/料號...',
        onChange: (val) => { draft.steps[sIdx].inputs[iIdx].itemCode = val; renderBomLivePreview(); }
      });
    });

    body.querySelectorAll('[data-tpl]').forEach(btn => btn.addEventListener('click', () => applyBomTemplate(btn.dataset.tpl)));
    body.querySelectorAll('[data-move-up]').forEach(btn => btn.addEventListener('click', () => { const i = Number(btn.dataset.moveUp); if (i > 0) { [draft.steps[i - 1], draft.steps[i]] = [draft.steps[i], draft.steps[i - 1]]; renumberBomSteps(); renderBomEditorWorkspace(); } }));
    body.querySelectorAll('[data-move-down]').forEach(btn => btn.addEventListener('click', () => { const i = Number(btn.dataset.moveDown); if (i < draft.steps.length - 1) { [draft.steps[i], draft.steps[i + 1]] = [draft.steps[i + 1], draft.steps[i]]; renumberBomSteps(); renderBomEditorWorkspace(); } }));
    body.querySelectorAll('[data-del-step]').forEach(btn => btn.addEventListener('click', () => { draft.steps.splice(Number(btn.dataset.delStep), 1); renumberBomSteps(); renderBomEditorWorkspace(); }));
    body.querySelectorAll('[data-add-inp]').forEach(btn => btn.addEventListener('click', () => {
      const sIdx = Number(btn.dataset.addInp);
      if (!matOptions.length) return E.showToast('無可投入料號', 'error');
      draft.steps[sIdx].inputs = draft.steps[sIdx].inputs || [];
      draft.steps[sIdx].inputs.push({ itemCode: matOptions[0].value, qtyPerUnit: 1 });
      renderBomEditorWorkspace();
    }));
    body.querySelectorAll('[data-del-inp]').forEach(btn => btn.addEventListener('click', () => { const [sIdx, iIdx] = btn.dataset.delInp.split(':').map(Number); draft.steps[sIdx].inputs.splice(iIdx, 1); renderBomEditorWorkspace(); }));
    body.querySelectorAll('.st-proc').forEach(el => el.addEventListener('change', () => { draft.steps[Number(el.dataset.sidx)].processName = el.value; renderBomLivePreview(); }));
    body.querySelectorAll('.st-scrap').forEach(el => el.addEventListener('input', () => { draft.steps[Number(el.dataset.sidx)].scrapRate = Math.max(0, Math.min(0.9, parseNumOrExpr(el.value, 0) / 100)); renderBomLivePreview(); }));
    body.querySelectorAll('.st-out').forEach(el => el.addEventListener('change', () => { draft.steps[Number(el.dataset.sidx)].isOutsourced = el.checked; }));
    body.querySelectorAll('.st-inherit').forEach(el => el.addEventListener('change', () => { draft.steps[Number(el.dataset.sidx)].inheritLot = el.checked; }));
    body.querySelectorAll('.inp-qty').forEach(el => el.addEventListener('input', () => { draft.steps[Number(el.dataset.sidx)].inputs[Number(el.dataset.iidx)].qtyPerUnit = E.roundQty(parseNumOrExpr(el.value, 0)); renderBomLivePreview(); }));
    body.querySelector('#btn-bom-add-step').addEventListener('click', () => { draft.steps.push({ seq: (draft.steps.length + 1) * 10, processName: getDefaultProc(draft.steps.length), scrapRate: 0.01, isOutsourced: false, inheritLot: true, inputs: [] }); renderBomEditorWorkspace(); });
    body.querySelector('#btn-bom-close').addEventListener('click', () => { CState.bomEditorOpen = false; CState.bomDraft = null; renderBomEditorContainer(); });
    body.querySelector('#btn-bom-save').addEventListener('click', handleBomSave);
    const resetV1Btn = body.querySelector('#btn-bom-reset-v1');
    if (resetV1Btn) resetV1Btn.addEventListener('click', () => handleBomResetV1(draft.outCode));
    const delBtn = body.querySelector('#btn-bom-delete-cur');
    if (delBtn) delBtn.addEventListener('click', () => handleBomDelete(draft.outCode));

    scanAndEnhanceAllControls(body);
    renderBomLivePreview();
  }

  function renumberBomSteps() {
    if (CState.bomDraft) CState.bomDraft.steps.forEach((st, idx) => { st.seq = (idx + 1) * 10; });
  }

  function renderBomLivePreview() {
    const box = document.getElementById('bom-live-preview');
    const draft = CState.bomDraft;
    if (!box || !draft) return;

    const cycle = E.checkBomCycle(draft.outCode, draft.steps, S.boms);
    const activeWips = E.getBomStepWip(draft.outCode);
    const tempBoms = Object.assign({}, S.boms, { [draft.outCode]: draft });
    const leafTotals = {};

    const expandTreeHtml = (code, qtyTheo, qtyWithScrap, depth) => {
      if (depth > 8) return `<div class="preview-tree-item">⚠️ 層級過深</div>`;
      const b = tempBoms[code];
      if (!b || !Array.isArray(b.steps) || b.steps.length === 0) {
        leafTotals[code] = { theo: E.roundQty((leafTotals[code] ? leafTotals[code].theo : 0) + qtyTheo), scrap: E.roundQty((leafTotals[code] ? leafTotals[code].scrap : 0) + qtyWithScrap) };
        return `<div class="preview-tree-item">🧱 <strong>${E.escapeHtml(code)}</strong>｜${E.roundQty(qtyTheo)}（含損 ${E.roundQty(qtyWithScrap)}）</div>`;
      }
      const cumYield = b.steps.reduce((acc, st) => acc * (1 - (Number(st.scrapRate) || 0)), 1);
      const stepsSorted = b.steps.slice().sort((a, b2) => (a.seq || 0) - (b2.seq || 0));
      let mult = 1;
      const childrenHtml = [];
      for (let i = stepsSorted.length - 1; i >= 0; i--) {
        const st = stepsSorted[i];
        mult = mult / (1 - Math.min(0.95, Math.max(0, Number(st.scrapRate) || 0)));
        (st.inputs || []).forEach(inp => { const u = Number(inp.qtyPerUnit) || 0; if (u > 0) childrenHtml.unshift(expandTreeHtml(inp.itemCode, qtyTheo * u, qtyWithScrap * mult * u, depth + 1)); });
      }
      return `<div class="preview-tree-item">⚙️ <strong>${E.escapeHtml(code)}</strong>（良率 ${E.roundQty(cumYield * 100)}%）${childrenHtml.join('')}</div>`;
    };

    const treeHtml = cycle ? '' : expandTreeHtml(draft.outCode, 1, 1, 0);
    const leafSummaryHtml = Object.keys(leafTotals).map(k => `<li><strong>${E.escapeHtml(k)}</strong>：${leafTotals[k].theo}（含損 <strong>${leafTotals[k].scrap}</strong>）</li>`).join('');

    box.innerHTML = `
      <h4 style="margin:0 0 8px;">🔍 展階預覽（每 1 單位）</h4>
      ${cycle ? `<div class="warn-callout">❌ 循環參照：${E.escapeHtml(cycle.join(' → '))}</div>` : ''}
      ${activeWips.length ? `<div class="yellow-callout">⚠️ 現有 WIP：${activeWips.map(w => `${w.label}=${w.qty}`).join('、')}</div>` : ''}
      ${!cycle ? `${treeHtml}<hr style="border:none; border-top:1px dashed #cbd5e1; margin:8px 0;" /><ul style="margin:4px 0 0 18px; padding:0; font-size:0.84rem;">${leafSummaryHtml || '<li>尚未指定材料</li>'}</ul>` : ''}`;
  }

  async function handleBomSave() {
    const body = document.getElementById('bom-editor-body');
    if (body && !resolveAllCalcInputs(body)) return;

    const draft = CState.bomDraft;
    if (!draft || !draft.steps || draft.steps.length === 0) return E.showToast('至少需 1 站', 'error');
    const cycle = E.checkBomCycle(draft.outCode, draft.steps, S.boms);
    if (cycle) return E.showToast(`循環參照：${cycle.join(' → ')}`, 'error');
    if (!draft.steps[0].inputs || draft.steps[0].inputs.length === 0) return E.showToast('首站須指定投入材料', 'error');
    for (const st of draft.steps) {
      for (const inp of (st.inputs || [])) {
        if (!inp.itemCode || Number(inp.qtyPerUnit) <= 0) return E.showToast(`站 ${st.seq} 用量須大於 0`, 'error');
      }
    }

    const newSeqSet = new Set(draft.steps.map(s => String(s.seq)));
    const orphanWips = E.getBomStepWip(draft.outCode).filter(w => { const m = w.label.match(/^站(\d+)/); return m && !newSeqSet.has(m[1]); });
    if (orphanWips.length > 0 && !confirm(`以下被刪站別仍有 WIP：${orphanWips.map(w => `${w.label}=${w.qty}`).join('、')}，確定覆寫？`)) return;

    const ts = serverNow(), logId = genId('LOGB'), qId = genId('QB');
    const finalBom = { outCode: draft.outCode, pattern: draft.pattern || 'MULTI_SEMI', version: (Number(draft.version) || 0) + 1, steps: draft.steps, updatedAt: ts };
    const logRec = { logId, action: 'BOM_UPDATE', refTxId: draft.outCode, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason: `BOM v${finalBom.version}`, serverTime: ts };

    try {
      await commitMultiPath({ [`public_view/boms/${draft.outCode}`]: finalBom, [`private_console/audit_logs/${logId}`]: logRec, [`private_console/sync_queue/${qId}`]: logRec, 'private_console/sync_flags/mirrorDirty': true });
      CState.bomDraft = JSON.parse(JSON.stringify(finalBom));
      E.showToast(`BOM「${draft.outCode}」已儲存 v${finalBom.version}`, 'success');
      renderBomEditorWorkspace();
      enhancePublicBomCards();
    } catch (err) { E.showToast('儲存失敗：' + err.message, 'error'); }
  }

  async function handleBomDelete(outCode) {
    if (!outCode || !S.boms[outCode]) return E.showToast('找不到此配方', 'error');
    if (!confirm(`確定刪除「${outCode}」的 BOM 配方？`)) return;

    const ts = serverNow(), logId = genId('LOGBD'), qId = genId('QBD');
    const logRec = { logId, action: 'BOM_DELETE', refTxId: outCode, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason: `刪除 BOM：${outCode}`, serverTime: ts };
    try {
      await commitMultiPath({ [`public_view/boms/${outCode}`]: null, [`private_console/audit_logs/${logId}`]: logRec, [`private_console/sync_queue/${qId}`]: logRec, 'private_console/sync_flags/mirrorDirty': true });
      if (CState.bomDraft && CState.bomDraft.outCode === outCode) { CState.bomEditorOpen = false; CState.bomDraft = null; }
      if (CState.selectedBomPickCode === outCode) CState.selectedBomPickCode = '';
      renderBomEditorContainer();
      enhancePublicBomCards();
      E.showToast(`已刪除 BOM「${outCode}」`, 'success');
    } catch (err) { E.showToast('刪除失敗：' + err.message, 'error'); }
  }

  /* ==================== [第三部分 - 第 1/2 次結束，請接著貼第三部分 - 第 2/2 次] ==================== */
                     /* ==================== 6. 管理員主控台（分批排程／Excel 11欄／圖號&料號／白名單／Audit） ==================== */
  function buildOrderItemOptionsHtml(selected = '') {
    const rank = { FG: 0, SEMI: 1, RAW: 2 };
    const codes = Object.keys(S.items || {}).filter(c => {
      const it = S.items[c];
      return it && (!it.archived || c === selected);
    }).sort((a, b) => {
      const ra = rank[S.items[a].type] ?? 9;
      const rb = rank[S.items[b].type] ?? 9;
      if (ra !== rb) return ra - rb;
      return a.localeCompare(b);
    });
    if (codes.length === 0) return `<option value="">（尚無啟用料號）</option>`;
    return codes.map(c => {
      const it = S.items[c];
      const wh = E.roundQty((S.computed.whStock && S.computed.whStock[c]) || 0);
      const fl = E.roundQty((S.computed.stock && S.computed.stock[c]) || 0);
      const searchExtra = [it.drawingNo || '', it.partNo || '', it.name || ''].join(' ').trim();
      return `<option value="${E.escapeHtml(c)}" data-search="${E.escapeHtml(searchExtra)}" ${c === selected ? 'selected' : ''}>${E.escapeHtml(c)} — ${E.escapeHtml(it.name || '')}${E.escapeHtml(formatItemSpecInline(it))}［${it.type}｜庫${wh}/現${fl}］</option>`;
    }).join('');
  }

  function renderAdminPanel() {
    const mount = document.getElementById('console-admin-mount');
    if (!mount || S.auth.role !== 'admin') return;

    const tabs = [
      { id: 'schedules', label: '📅 出貨排程' },
      { id: 'items', label: '📦 料號／圖號管理' },
      { id: 'whitelist', label: '🔐 白名單權限' },
      { id: 'audit', label: '🕵️ 操作履歷' }
    ];

    mount.innerHTML = `
      <div class="panel-header"><h2>🛡️ 主控台管理</h2></div>
      <div class="subtab-bar">${tabs.map(t => `<button type="button" class="subtab-btn ${CState.adminSubTab === t.id ? 'active' : ''}" data-admintab="${t.id}">${t.label}</button>`).join('')}</div>
      <div id="admin-sub-content"></div>`;

    mount.querySelectorAll('[data-admintab]').forEach(btn => btn.addEventListener('click', () => { CState.adminSubTab = btn.dataset.admintab; renderAdminPanel(); }));
    const box = mount.querySelector('#admin-sub-content');
    if (CState.adminSubTab === 'schedules') renderAdminSchedules(box);
    else if (CState.adminSubTab === 'items') renderAdminItems(box);
    else if (CState.adminSubTab === 'whitelist') renderAdminWhitelist(box);
    else renderAdminAudit(box);
  }

  function renderAdminSchedulesTable() {
    const tbody = document.getElementById('admin-sched-tbody');
    if (!tbody) return;
    const groups = getGroupedOrderPacks();
    const lightIco = { GREEN: '🟢', YELLOW: '🟡', RED: '🔴', ISSUE: '⚠️', CLOSED: '⚪' };

    if (groups.length === 0) {
      tbody.innerHTML = `<tr><td colspan="7" class="empty-state">尚無訂單排程</td></tr>`;
      return;
    }

    tbody.innerHTML = groups.map(g => {
      const badgeCls = g.light === 'GREEN' ? 'badge-green' : (g.light === 'YELLOW' ? 'badge-yellow' : (g.light === 'CLOSED' ? 'badge-raw' : 'badge-red'));
      const rawStatus = g.hasIssue ? 'ISSUE' : ((g.lines[0] && g.lines[0].sc && g.lines[0].sc.status) || (g.isClosed ? 'CLOSED' : 'OPEN'));
      return `
        <tr>
          <td>
            <strong>${E.escapeHtml(g.orderNo)}</strong>
            <div><span class="badge badge-blue">${g.lines.length} 批</span>${g.orderDate ? ` <span class="muted">接單:${E.escapeHtml(g.orderDate)}</span>` : ''}</div>
            ${g.note ? `<div class="muted" style="font-size:0.76rem;">${E.escapeHtml(g.note)}</div>` : ''}
          </td>
          <td><strong>${E.escapeHtml(g.dueDate)}</strong><div>${formatCountdownBadge(g.dueDate, g.isClosed, g.hasIssue)}</div></td>
          <td style="font-size:0.82rem;">
            ${g.lines.map(l => `
              <div style="margin-bottom:3px;">
                ${lightIco[l.light]}
                ${l.sc.poLine ? `<span class="muted">L${E.escapeHtml(l.sc.poLine)}</span> ` : ''}
                <strong>${E.escapeHtml(l.sc.itemCode)}</strong>
                ${l.sc.invoiceNo ? `<code>[${E.escapeHtml(l.sc.invoiceNo)}]</code>` : ''}
                <span class="muted">(${E.escapeHtml(l.sc.dueDate || '待排期')}｜已出${l.shippedQty}/批${l.qty}${l.sc.poQty ? `/總${l.sc.poQty}` : ''}，欠<strong>${l.remaining}</strong>)</span>
                ${l.isIssue ? `<span style="color:var(--red); font-weight:700;"> ⚠️${E.escapeHtml(l.sc.issueReason || '')}</span>` : ''}
              </div>`).join('')}
          </td>
          <td><span class="badge ${badgeCls}">${lightIco[g.light]} ${E.escapeHtml(g.shortTag)}</span></td>
          <td>P${g.priority}</td>
          <td><span class="badge ${g.isClosed ? 'badge-raw' : (g.hasIssue ? 'badge-red' : 'badge-green')}">${E.escapeHtml(rawStatus)}</span></td>
          <td>
            <div style="display:flex; gap:5px; flex-wrap:wrap;">
              <button type="button" class="btn btn-outline btn-sm" data-view-ord="${E.escapeHtml(g.orderNo)}">🔍</button>
              <button type="button" class="btn btn-primary btn-sm" data-edit-ord="${E.escapeHtml(g.orderNo)}">✏️ 修改</button>
              <button type="button" class="btn btn-outline btn-sm" data-toggle-ord="${E.escapeHtml(g.orderNo)}">${g.isClosed ? '重開' : '結案'}</button>
              <button type="button" class="btn btn-danger btn-sm" data-del-ord="${E.escapeHtml(g.orderNo)}">🗑️</button>
            </div>
          </td>
        </tr>`;
    }).join('');

    tbody.querySelectorAll('[data-view-ord]').forEach(btn => btn.addEventListener('click', () => openOrderDetailModal(btn.dataset.viewOrd)));
    tbody.querySelectorAll('[data-edit-ord]').forEach(btn => btn.addEventListener('click', () => openEditOrderModal(btn.dataset.editOrd)));
    tbody.querySelectorAll('[data-del-ord]').forEach(btn => btn.addEventListener('click', () => handleDeleteOrder(btn.dataset.delOrd)));
    tbody.querySelectorAll('[data-toggle-ord]').forEach(btn => btn.addEventListener('click', () => handleToggleOrderStatus(btn.dataset.toggleOrd)));
  }

  function renderAdminSchedules(box) {
    box.innerHTML = `
      <div class="card" style="margin-bottom:14px;">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap; margin-bottom:10px;">
          <h3 style="margin:0;">＋ 新增出貨排程（支援同 PO 多分批、不同 INVOICE 與出貨日）</h3>
          <div style="display:flex; gap:6px;">
            <button type="button" class="btn btn-outline btn-sm" id="btn-sc-dl-tpl">⬇️ 11欄範本</button>
            <button type="button" class="btn btn-primary btn-sm" id="btn-sc-excel-imp">📥 Excel 導入排程</button>
          </div>
        </div>
        <form id="form-add-sched">
          <div class="form-row-2" style="grid-template-columns: 1.2fr 1fr 0.6fr 1.3fr;">
            <div><label>PO NUMBER / 訂單號</label><input type="text" id="sc-order-no" class="input" required placeholder="如 PO-20261220" /></div>
            <div><label>收到訂單日</label><input type="date" id="sc-order-date" class="input" value="${localTodayStr(0)}" /></div>
            <div><label>優先權</label><input type="number" id="sc-prio" class="input" min="1" max="99" value="1" /></div>
            <div><label>備註</label><input type="text" id="sc-note" class="input" placeholder="選填" /></div>
          </div>

          <div class="order-lines-box">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
              <strong style="font-size:0.84rem;">📦 產品與分批明細（型號 / PO LINE / 訂單總數 / 出貨數 / INVOICE / 出貨日）</strong>
              <button type="button" class="btn btn-outline btn-sm" id="btn-sc-add-line">＋ 新增一列</button>
            </div>
            <div id="sc-lines-wrap"></div>
          </div>

          <button type="submit" class="btn btn-primary btn-block">＋ 建立排程</button>
        </form>
      </div>

      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>PO / 接單日</th><th>最早出貨日</th><th>產品與分批明細</th><th>備料</th><th>優先</th><th>狀態</th><th>操作</th></tr></thead>
          <tbody id="admin-sched-tbody"></tbody>
        </table>
      </div>`;

    box.querySelector('#btn-sc-dl-tpl').addEventListener('click', downloadExcelTemplate);
    box.querySelector('#btn-sc-excel-imp').addEventListener('click', () => openExcelImportModal('SCHEDULE'));

    const linesWrap = box.querySelector('#sc-lines-wrap');
    const addCreateLineRow = (defaultQty = 30) => {
      const nextIdx = linesWrap.querySelectorAll('.order-line-row').length + 1;
      const row = document.createElement('div');
      row.className = 'order-line-row';
      row.innerHTML = `
        <select class="input sc-line-item" required>${buildOrderItemOptionsHtml('')}</select>
        <input type="text" class="input sc-line-poline" value="${nextIdx}" placeholder="LINE" title="PO LINE" />
        <input type="number" class="input sc-line-poqty" min="0" value="${defaultQty}" placeholder="總數" title="訂單總數" />
        <input type="number" class="input sc-line-qty" min="0.0001" required value="${defaultQty}" placeholder="出貨數" title="本批出貨數" />
        <input type="text" class="input sc-line-inv" placeholder="INVOICE" title="發票號碼" />
        <input type="date" class="input sc-line-date" required value="${localTodayStr(7 * nextIdx)}" title="本批出貨日" />
        <button type="button" class="btn btn-outline btn-sm btn-rm-sc-line">✕</button>`;
      row.querySelector('.btn-rm-sc-line').addEventListener('click', () => {
        if (linesWrap.querySelectorAll('.order-line-row').length > 1) row.remove();
        else E.showToast('至少需保留 1 列', 'error');
      });
      linesWrap.appendChild(row);
      scanAndEnhanceAllControls(row);
    };

    addCreateLineRow(30);
    box.querySelector('#btn-sc-add-line').addEventListener('click', () => addCreateLineRow(30));

    box.querySelector('#form-add-sched').addEventListener('submit', async e => {
      e.preventDefault();
      const orderNo = box.querySelector('#sc-order-no').value.trim();
      if (!orderNo || /[.$#\[\]\/]/.test(orderNo)) return E.showToast('訂單號碼不可含 . $ # [ ] /', 'error');
      if (getGroupedOrderPacks().some(g => g.orderNo === orderNo) || (S.schedules && S.schedules[orderNo])) {
        return E.showToast(`訂單「${orderNo}」已存在，請點下方修改`, 'error');
      }

      const lineRows = Array.from(linesWrap.querySelectorAll('.order-line-row'));
      const parsedLines = [];
      for (let i = 0; i < lineRows.length; i++) {
        const itemCode = lineRows[i].querySelector('.sc-line-item').value;
        const poLine = lineRows[i].querySelector('.sc-line-poline').value.trim() || String(i + 1);
        const poQty = E.roundQty(parseNumOrExpr(lineRows[i].querySelector('.sc-line-poqty').value, 0));
        const qty = E.roundQty(parseNumOrExpr(lineRows[i].querySelector('.sc-line-qty').value, 0));
        const invoiceNo = lineRows[i].querySelector('.sc-line-inv').value.trim();
        const dueDate = lineRows[i].querySelector('.sc-line-date').value;
        if (!itemCode || qty <= 0 || !dueDate) return E.showToast(`第 ${i + 1} 列資料不完整`, 'error');
        parsedLines.push({ itemCode, poLine, poQty: poQty || qty, qty, invoiceNo, dueDate });
      }

      const orderDate = box.querySelector('#sc-order-date').value;
      const priority = Number(parseNumOrExpr(box.querySelector('#sc-prio').value, 1)) || 1;
      const note = box.querySelector('#sc-note').value.trim();
      const ts = serverNow(), logId = genId('LOGS'), qId = genId('QS'), updates = {};

      parsedLines.forEach((ln, idx) => {
        const it = S.items[ln.itemCode] || {};
        const invKey = sanitizeFirebaseKey(ln.invoiceNo);
        let schedId = parsedLines.length === 1 && !invKey
          ? orderNo
          : `${sanitizeFirebaseKey(orderNo)}-L${sanitizeFirebaseKey(ln.poLine) || (idx + 1)}${invKey ? '-' + invKey : ''}`;
        let suffix = 2;
        while ((S.schedules && S.schedules[schedId]) || updates[`public_view/schedules/${schedId}`]) {
          schedId = `${sanitizeFirebaseKey(orderNo)}-L${sanitizeFirebaseKey(ln.poLine) || (idx + 1)}-${suffix++}`;
        }
        updates[`public_view/schedules/${schedId}`] = {
          schedId, orderNo, poNumber: orderNo, poLine: ln.poLine, lineNo: Number(ln.poLine) || (idx + 1),
          orderDate, poQty: ln.poQty, invoiceNo: ln.invoiceNo,
          drawingNo: it.drawingNo || '', partNo: it.partNo || '',
          itemCode: ln.itemCode, qty: ln.qty, shippedQty: 0, dueDate: ln.dueDate,
          priority, status: 'OPEN', issueFlag: false, issueReason: '', note, updatedAt: ts
        };
      });

      const logRec = { logId, action: 'SCHED_CREATE', refTxId: orderNo, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason: `建立訂單 ${orderNo}（${parsedLines.length} 批）`, serverTime: ts };
      updates[`private_console/audit_logs/${logId}`] = logRec;
      updates[`private_console/sync_queue/${qId}`] = logRec;
      updates['private_console/sync_flags/mirrorDirty'] = true;

      try {
        await commitMultiPath(updates);
        E.showToast(`訂單「${orderNo}」已建立`, 'success');
        renderAdminPanel();
      } catch (err) { E.showToast('建立失敗：' + err.message, 'error'); }
    });

    scanAndEnhanceAllControls(box);
    renderAdminSchedulesTable();
  }

  function openEditOrderModal(origOrderNo) {
    if (S.auth.role !== 'admin') return E.showToast('僅限管理員修改', 'error');
    const group = getGroupedOrderPacks().find(g => g.orderNo === origOrderNo);
    if (!group) return E.showToast('找不到排程', 'error');

    const wrap = document.createElement('div');
    wrap.className = 'wms-modal-backdrop';
    wrap.innerHTML = `
      <div class="wms-modal wide">
        <h3>✏️ 修改訂單：${E.escapeHtml(group.orderNo)}</h3>
        <form id="form-edit-order-modal">
          <div class="form-row-2" style="grid-template-columns: 1.2fr 1fr 0.6fr 1.3fr;">
            <div><label>PO NUMBER / 訂單號</label><input type="text" id="ed-ord-no" class="input" required value="${E.escapeHtml(group.orderNo)}" /></div>
            <div><label>收到訂單日</label><input type="date" id="ed-ord-date" class="input" value="${E.escapeHtml(group.orderDate || '')}" /></div>
            <div><label>優先權</label><input type="number" id="ed-ord-prio" class="input" min="1" max="99" value="${group.priority}" /></div>
            <div><label>備註</label><input type="text" id="ed-ord-note" class="input" value="${E.escapeHtml(group.note || '')}" /></div>
          </div>

          <div class="order-lines-box">
            <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:8px;">
              <strong style="font-size:0.84rem;">📦 分批明細（型號 / LINE / 總數 / 出貨數 / INVOICE / 出貨日 / 狀態）</strong>
              <button type="button" class="btn btn-outline btn-sm" id="btn-ed-add-line">＋ 新增分批</button>
            </div>
            <div id="ed-lines-wrap"></div>
          </div>

          <div class="wms-modal-actions">
            <button type="button" class="btn btn-outline" id="ed-ord-cancel">取消</button>
            <button type="submit" class="btn btn-primary">💾 儲存修改</button>
          </div>
        </form>
      </div>`;

    document.body.appendChild(wrap);
    const linesWrap = wrap.querySelector('#ed-lines-wrap');

    const appendEditLineRow = (ln = null) => {
      const sc = ln ? ln.sc : {};
      const row = document.createElement('div');
      row.className = 'order-line-row edit-mode';
      row.dataset.origSchedId = sc.schedId || '';
      row.innerHTML = `
        <select class="input ed-ln-item" required>${buildOrderItemOptionsHtml(sc.itemCode || '')}</select>
        <input type="text" class="input ed-ln-poline" value="${E.escapeHtml(sc.poLine || sc.lineNo || '1')}" placeholder="LINE" title="PO LINE" />
        <input type="number" class="input ed-ln-poqty" min="0" value="${sc.poQty || (ln ? ln.qty : 30)}" placeholder="總數" title="訂單總數" />
        <input type="number" class="input ed-ln-qty" min="0.0001" required value="${ln ? ln.qty : 30}" placeholder="出貨數" title="本批出貨數" />
        <input type="text" class="input ed-ln-inv" value="${E.escapeHtml(sc.invoiceNo || '')}" placeholder="INVOICE" title="發票號碼" />
        <input type="date" class="input ed-ln-date" required value="${E.escapeHtml((sc.dueDate && /^\d{4}-\d{2}-\d{2}$/.test(sc.dueDate)) ? sc.dueDate : localTodayStr(7))}" title="本批出貨日" />
        <select class="input ed-ln-status">
          <option value="OPEN" ${sc.status !== 'CLOSED' && sc.status !== 'AUTO_CLOSED' ? 'selected' : ''}>OPEN</option>
          <option value="CLOSED" ${sc.status === 'CLOSED' || sc.status === 'AUTO_CLOSED' ? 'selected' : ''}>CLOSED</option>
        </select>
        <button type="button" class="btn btn-danger btn-sm btn-rm-ed-line">✕</button>`;

      row.querySelector('.btn-rm-ed-line').addEventListener('click', () => {
        if (linesWrap.querySelectorAll('.order-line-row').length > 1) row.remove();
        else E.showToast('至少需保留 1 列', 'error');
      });
      linesWrap.appendChild(row);
      scanAndEnhanceAllControls(row);
    };

    group.lines.forEach(ln => appendEditLineRow(ln));
    wrap.querySelector('#btn-ed-add-line').addEventListener('click', () => appendEditLineRow(null));
    scanAndEnhanceAllControls(wrap);

    wrap.querySelector('#ed-ord-cancel').addEventListener('click', () => wrap.remove());
    wrap.querySelector('#form-edit-order-modal').addEventListener('submit', async e => {
      e.preventDefault();
      const newOrderNo = wrap.querySelector('#ed-ord-no').value.trim();
      if (!newOrderNo || /[.$#\[\]\/]/.test(newOrderNo)) return E.showToast('訂單號碼不合法', 'error');
      if (getGroupedOrderPacks().some(g => g.orderNo === newOrderNo && g.orderNo !== origOrderNo)) {
        return E.showToast(`訂單「${newOrderNo}」已被使用`, 'error');
      }

      const orderDate = wrap.querySelector('#ed-ord-date').value;
      const newPrio = Number(parseNumOrExpr(wrap.querySelector('#ed-ord-prio').value, 1)) || 1;
      const newNote = wrap.querySelector('#ed-ord-note').value.trim();

      const rowEls = Array.from(linesWrap.querySelectorAll('.order-line-row'));
      const newLines = [];
      for (let i = 0; i < rowEls.length; i++) {
        const origId = rowEls[i].dataset.origSchedId || '';
        const oldSc = origId && S.schedules ? S.schedules[origId] : null;
        const itemCode = rowEls[i].querySelector('.ed-ln-item').value;
        const poLine = rowEls[i].querySelector('.ed-ln-poline').value.trim() || String(i + 1);
        const poQty = E.roundQty(parseNumOrExpr(rowEls[i].querySelector('.ed-ln-poqty').value, 0));
        const qty = E.roundQty(parseNumOrExpr(rowEls[i].querySelector('.ed-ln-qty').value, 0));
        const invoiceNo = rowEls[i].querySelector('.ed-ln-inv').value.trim();
        const dueDate = rowEls[i].querySelector('.ed-ln-date').value;
        const shippedQty = oldSc ? E.roundQty(Number(oldSc.shippedQty) || 0) : 0;
        let status = rowEls[i].querySelector('.ed-ln-status').value;
        if (!itemCode || qty <= 0 || !dueDate) return E.showToast(`第 ${i + 1} 列資料有誤`, 'error');
        if (oldSc && oldSc.issueFlag) status = 'ISSUE';
        else if (status === 'OPEN' && shippedQty >= qty) status = 'CLOSED';
        newLines.push({ origId, oldSc, itemCode, poLine, poQty: poQty || qty, qty, shippedQty, invoiceNo, dueDate, status });
      }

      const ts = serverNow(), logId = genId('LOGS'), qId = genId('QS'), updates = {};
      const origIdsSet = new Set(group.lines.map(l => l.sc.schedId));
      const usedNewIds = new Set();
      const idRemap = {};

      origIdsSet.forEach(oldId => { updates[`public_view/schedules/${oldId}`] = null; });

      const allocNewSchedId = (preferred) => {
        let candidate = preferred, idx = 2;
        while (usedNewIds.has(candidate) || (S.schedules && S.schedules[candidate] && !origIdsSet.has(candidate))) {
          candidate = `${preferred}-${idx++}`;
        }
        usedNewIds.add(candidate);
        return candidate;
      };

      newLines.forEach((ln, idx) => {
        const it = S.items[ln.itemCode] || {};
        let targetId = '';
        if (newOrderNo === origOrderNo && ln.origId && !usedNewIds.has(ln.origId)) {
          targetId = ln.origId;
          usedNewIds.add(targetId);
        } else {
          const invKey = sanitizeFirebaseKey(ln.invoiceNo);
          targetId = allocNewSchedId(`${sanitizeFirebaseKey(newOrderNo)}-L${sanitizeFirebaseKey(ln.poLine) || (idx + 1)}${invKey ? '-' + invKey : ''}`);
        }
        if (ln.origId && ln.origId !== targetId) idRemap[ln.origId] = targetId;

        updates[`public_view/schedules/${targetId}`] = {
          ...(ln.oldSc || {}),
          schedId: targetId, orderNo: newOrderNo, poNumber: newOrderNo, poLine: ln.poLine, lineNo: Number(ln.poLine) || (idx + 1),
          orderDate, poQty: ln.poQty, invoiceNo: ln.invoiceNo,
          drawingNo: it.drawingNo || '', partNo: it.partNo || '',
          itemCode: ln.itemCode, qty: ln.qty, shippedQty: ln.shippedQty, dueDate: ln.dueDate,
          priority: newPrio, status: ln.status, note: newNote, updatedAt: ts
        };
      });

      if (Object.keys(idRemap).length > 0) {
        Object.keys(S.transactions || {}).forEach(txId => {
          const tx = S.transactions[txId];
          if (tx && tx.schedId && idRemap[tx.schedId]) updates[`public_view/transactions/${txId}/schedId`] = idRemap[tx.schedId];
        });
      }

      const logRec = { logId, action: 'SCHED_UPDATE', refTxId: newOrderNo, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason: `更新訂單 ${newOrderNo}（${newLines.length} 批）`, serverTime: ts };
      updates[`private_console/audit_logs/${logId}`] = logRec;
      updates[`private_console/sync_queue/${qId}`] = logRec;
      updates['private_console/sync_flags/mirrorDirty'] = true;

      try {
        await commitMultiPath(updates);
        wrap.remove();
        E.showToast(`訂單「${newOrderNo}」已更新`, 'success');
        renderAdminPanel();
      } catch (err) { E.showToast('更新失敗：' + err.message, 'error'); }
    });
  }

  async function handleToggleOrderStatus(orderNo) {
    const group = getGroupedOrderPacks().find(g => g.orderNo === orderNo);
    if (!group) return;
    if (group.isClosed && group.totalRemaining <= 0.0001) {
      E.showToast('各品項已出滿（欠數 0），請先調整數量再重開', 'error');
      openEditOrderModal(orderNo);
      return;
    }
    const nextStatus = group.isClosed ? 'OPEN' : 'CLOSED';
    const ts = serverNow(), logId = genId('LOGS'), qId = genId('QS'), updates = {};
    group.lines.forEach(l => { updates[`public_view/schedules/${l.sc.schedId}/status`] = nextStatus; });
    const logRec = { logId, action: 'SCHED_UPDATE', refTxId: orderNo, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason: `訂單 ${orderNo} 狀態 ➔ ${nextStatus}`, serverTime: ts };
    updates[`private_console/audit_logs/${logId}`] = logRec;
    updates[`private_console/sync_queue/${qId}`] = logRec;
    updates['private_console/sync_flags/mirrorDirty'] = true;
    await commitMultiPath(updates);
    E.showToast(`訂單 ${orderNo} ➔ ${nextStatus}`);
    renderAdminPanel();
  }

  async function handleDeleteOrder(orderNo) {
    const group = getGroupedOrderPacks().find(g => g.orderNo === orderNo);
    if (!group) return;
    if (!confirm(`確定刪除訂單「${orderNo}」（${group.lines.length} 批）？`)) return;
    const ts = serverNow(), logId = genId('LOGSD'), qId = genId('QSD'), updates = {};
    group.lines.forEach(l => { updates[`public_view/schedules/${l.sc.schedId}`] = null; });
    const logRec = { logId, action: 'SCHED_DELETE', refTxId: orderNo, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason: `刪除訂單 ${orderNo}`, serverTime: ts };
    updates[`private_console/audit_logs/${logId}`] = logRec;
    updates[`private_console/sync_queue/${qId}`] = logRec;
    updates['private_console/sync_flags/mirrorDirty'] = true;
    try { await commitMultiPath(updates); E.showToast(`已刪除訂單「${orderNo}」`, 'success'); renderAdminPanel(); }
    catch (err) { E.showToast('刪除失敗：' + err.message, 'error'); }
  }

  /* ==================== 管理員料號管理（支援圖號 & 料號雙格選填） ==================== */
  function renderAdminItems(box) {
    const codes = Object.keys(S.items || {}).sort();
    box.innerHTML = `
      <div class="card" style="margin-bottom:14px;">
        <h3>＋ 新增型號（圖號與料號可擇一填寫或兩格都填）</h3>
        <form id="form-add-item">
          <div class="form-row-2" style="grid-template-columns: repeat(3, 1fr);">
            <div><label>型號代碼</label><input type="text" id="it-code" class="input" required placeholder="如 400-PAD" /></div>
            <div><label>品名規格</label><input type="text" id="it-name" class="input" required placeholder="如 400-PAD" /></div>
            <div><label>類別</label><select id="it-type" class="input"><option value="RAW">原料 RAW</option><option value="SEMI">半成品 SEMI</option><option value="FG">成品 FG</option></select></div>
          </div>
          <div class="form-row-2">
            <div><label>圖號（選填，可擇一或都填）</label><input type="text" id="it-drawing" class="input" placeholder="如 DWG-400A" /></div>
            <div><label>料號（選填，可擇一或都填）</label><input type="text" id="it-part" class="input" placeholder="如 P-40001" /></div>
          </div>
          <div class="form-row-2" style="grid-template-columns: repeat(4, 1fr);">
            <div><label>單位</label><input type="text" id="it-unit" class="input" value="顆" /></div>
            <div><label>🏬 庫房期初</label><input type="number" id="it-wh-init" class="input" step="0.0001" value="0" /></div>
            <div><label>🏭 現場期初</label><input type="number" id="it-init" class="input" step="0.0001" value="0" /></div>
            <div><label>安全庫存</label><input type="number" id="it-safe" class="input" step="0.0001" value="20" /></div>
          </div>
          <div class="form-row-2" style="grid-template-columns: 1fr auto; align-items:end;">
            <div><label>備註</label><input type="text" id="it-note" class="input" placeholder="選填" /></div>
            <button type="submit" class="btn btn-primary">＋ 建立</button>
          </div>
        </form>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>型號 / 品名</th><th>圖號 / 料號</th><th>類別</th><th class="num">期初（庫/現）</th><th class="num">安全量</th><th>操作</th></tr></thead>
          <tbody>
            ${codes.length === 0 ? `<tr><td colspan="6" class="empty-state">尚無資料</td></tr>` : codes.map(code => {
              const it = S.items[code], usage = E.getItemUsage(code);
              return `
                <tr style="${it.archived ? 'opacity:0.6; background:#f8fafc;' : ''}">
                  <td><strong>${E.escapeHtml(code)}</strong><div class="muted">${E.escapeHtml(it.name || '')}</div></td>
                  <td style="font-size:0.82rem;">
                    <div>圖：<strong>${E.escapeHtml(it.drawingNo || '--')}</strong></div>
                    <div>料：<strong>${E.escapeHtml(it.partNo || '--')}</strong></div>
                  </td>
                  <td><span class="badge ${it.type === 'FG' ? 'badge-fg' : (it.type === 'SEMI' ? 'badge-semi' : 'badge-raw')}">${E.escapeHtml(it.type)}</span></td>
                  <td class="num">${Number(it.whInitialQty) || 0} / ${Number(it.initialQty) || 0}</td>
                  <td class="num">${Number(it.safetyStock) || 0}</td>
                  <td>
                    <div style="display:flex; gap:5px; flex-wrap:wrap;">
                      <button type="button" class="btn btn-outline btn-sm" data-edit-item="${E.escapeHtml(code)}">✏️ 編輯</button>
                      <button type="button" class="btn btn-outline btn-sm" data-rename-item="${E.escapeHtml(code)}">🔤 改號</button>
                      <button type="button" class="btn btn-warning btn-sm" data-archive-item="${E.escapeHtml(code)}">${it.archived ? '啟用' : '停用'}</button>
                      ${usage.canHardDelete ? `<button type="button" class="btn btn-danger btn-sm" data-delete-item="${E.escapeHtml(code)}">🗑️</button>` : ''}
                    </div>
                  </td>
                </tr>`;
            }).join('')}
          </tbody>
        </table>
      </div>`;

    box.querySelector('#form-add-item').addEventListener('submit', async e => {
      e.preventDefault();
      const code = box.querySelector('#it-code').value.trim();
      if (!code || /[.$#\[\]\/]/.test(code)) return E.showToast('型號代碼不可含 . $ # [ ] /', 'error');
      if (S.items[code]) return E.showToast(`型號「${code}」已存在`, 'error');

      const ts = serverNow(), logId = genId('LOGI'), qId = genId('QI');
      const rec = {
        code, name: box.querySelector('#it-name').value.trim(), type: box.querySelector('#it-type').value,
        drawingNo: box.querySelector('#it-drawing').value.trim(), partNo: box.querySelector('#it-part').value.trim(),
        unit: box.querySelector('#it-unit').value.trim() || '顆',
        whInitialQty: E.roundQty(parseNumOrExpr(box.querySelector('#it-wh-init').value, 0)),
        initialQty: E.roundQty(parseNumOrExpr(box.querySelector('#it-init').value, 0)),
        safetyStock: E.roundQty(parseNumOrExpr(box.querySelector('#it-safe').value, 0)),
        note: box.querySelector('#it-note').value.trim(), archived: false, updatedAt: ts
      };
      const logRec = { logId, action: 'ITEM_UPSERT', refTxId: code, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason: `新增 ${code}`, serverTime: ts };
      await commitMultiPath({ [`public_view/items/${code}`]: rec, [`private_console/audit_logs/${logId}`]: logRec, [`private_console/sync_queue/${qId}`]: logRec, 'private_console/sync_flags/itemsDirty': true, 'private_console/sync_flags/mirrorDirty': true });
      E.showToast(`已建立 ${code}`, 'success');
      renderAdminPanel();
    });

    box.querySelectorAll('[data-edit-item]').forEach(btn => btn.addEventListener('click', () => openEditItemModal(btn.dataset.editItem)));
    box.querySelectorAll('[data-rename-item]').forEach(btn => btn.addEventListener('click', () => openRenameItemModal(btn.dataset.renameItem)));
    box.querySelectorAll('[data-archive-item]').forEach(btn => btn.addEventListener('click', () => handleToggleArchiveItem(btn.dataset.archiveItem)));
    box.querySelectorAll('[data-delete-item]').forEach(btn => btn.addEventListener('click', () => handleHardDeleteItem(btn.dataset.deleteItem)));
    scanAndEnhanceAllControls(box);
  }

  function openEditItemModal(code) {
    const it = S.items[code];
    if (!it) return;
    const wrap = document.createElement('div');
    wrap.className = 'wms-modal-backdrop';
    wrap.innerHTML = `
      <div class="wms-modal">
        <h3>✏️ 編輯：${E.escapeHtml(code)}</h3>
        <form id="form-edit-item-modal">
          <div class="form-row"><label>品名規格</label><input type="text" id="ed-name" class="input" required value="${E.escapeHtml(it.name || '')}" /></div>
          <div class="form-row-2">
            <div><label>圖號（選填，可擇一或都填）</label><input type="text" id="ed-drawing" class="input" value="${E.escapeHtml(it.drawingNo || '')}" placeholder="如 DWG-400A" /></div>
            <div><label>料號（選填，可擇一或都填）</label><input type="text" id="ed-part" class="input" value="${E.escapeHtml(it.partNo || '')}" placeholder="如 P-40001" /></div>
          </div>
          <div class="form-row-2">
            <div><label>類別</label><select id="ed-type" class="input"><option value="RAW" ${it.type === 'RAW' ? 'selected' : ''}>原料 RAW</option><option value="SEMI" ${it.type === 'SEMI' ? 'selected' : ''}>半成品 SEMI</option><option value="FG" ${it.type === 'FG' ? 'selected' : ''}>成品 FG</option></select></div>
            <div><label>單位</label><input type="text" id="ed-unit" class="input" value="${E.escapeHtml(it.unit || '顆')}" /></div>
          </div>
          <div class="form-row-2" style="grid-template-columns: repeat(3, 1fr);">
            <div><label>🏬 庫房期初</label><input type="number" id="ed-wh-init" class="input" step="0.0001" value="${Number(it.whInitialQty) || 0}" /></div>
            <div><label>🏭 現場期初</label><input type="number" id="ed-init" class="input" step="0.0001" value="${Number(it.initialQty) || 0}" /></div>
            <div><label>安全庫存</label><input type="number" id="ed-safe" class="input" step="0.0001" value="${Number(it.safetyStock) || 0}" /></div>
          </div>
          <div class="form-row"><label>備註</label><input type="text" id="ed-note" class="input" value="${E.escapeHtml(it.note || '')}" /></div>
          <div class="wms-modal-actions">
            <button type="button" class="btn btn-outline" id="ed-cancel">取消</button>
            <button type="submit" class="btn btn-primary">💾 儲存</button>
          </div>
        </form>
      </div>`;
    document.body.appendChild(wrap);
    scanAndEnhanceAllControls(wrap);
    wrap.querySelector('#ed-cancel').addEventListener('click', () => wrap.remove());
    wrap.querySelector('#form-edit-item-modal').addEventListener('submit', async e => {
      e.preventDefault();
      const ts = serverNow(), logId = genId('LOGI'), qId = genId('QI');
      const updated = {
        ...it, code, name: wrap.querySelector('#ed-name').value.trim(), type: wrap.querySelector('#ed-type').value,
        drawingNo: wrap.querySelector('#ed-drawing').value.trim(), partNo: wrap.querySelector('#ed-part').value.trim(),
        unit: wrap.querySelector('#ed-unit').value.trim() || '顆',
        whInitialQty: E.roundQty(parseNumOrExpr(wrap.querySelector('#ed-wh-init').value, 0)),
        initialQty: E.roundQty(parseNumOrExpr(wrap.querySelector('#ed-init').value, 0)),
        safetyStock: E.roundQty(parseNumOrExpr(wrap.querySelector('#ed-safe').value, 0)),
        note: wrap.querySelector('#ed-note').value.trim(), updatedAt: ts
      };
      const logRec = { logId, action: 'ITEM_UPSERT', refTxId: code, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason: `更新 ${code}（圖:${updated.drawingNo || '-'} 料:${updated.partNo || '-'}）`, serverTime: ts };
      await commitMultiPath({ [`public_view/items/${code}`]: updated, [`private_console/audit_logs/${logId}`]: logRec, [`private_console/sync_queue/${qId}`]: logRec, 'private_console/sync_flags/itemsDirty': true, 'private_console/sync_flags/mirrorDirty': true });
      wrap.remove();
      E.showToast(`已更新 ${code}`, 'success');
      renderAdminPanel();
    });
  }

  function openRenameItemModal(oldCode) {
    const it = S.items[oldCode];
    if (!it) return;
    const usage = E.getItemUsage(oldCode);
    const wrap = document.createElement('div');
    wrap.className = 'wms-modal-backdrop';
    wrap.innerHTML = `
      <div class="wms-modal">
        <h3>🔤 變更型號：${E.escapeHtml(oldCode)}</h3>
        <div class="info-callout">將同步遷移 BOM ${usage.bomRefs.length} 筆、排程 ${usage.schedCount} 筆與單據 ${usage.txCount} 筆。</div>
        <div class="form-row"><label>新型號代碼</label><input type="text" id="rn-new-code" class="input" required placeholder="不可含 . $ # [ ] /" /></div>
        <div class="form-row"><label>原因（必填）</label><input type="text" id="rn-reason" class="input" required /></div>
        <div class="wms-modal-actions">
          <button type="button" class="btn btn-outline" id="rn-cancel">取消</button>
          <button type="button" class="btn btn-primary" id="rn-ok">確認更名</button>
        </div>
      </div>`;
    document.body.appendChild(wrap);
    wrap.querySelector('#rn-cancel').addEventListener('click', () => wrap.remove());
    wrap.querySelector('#rn-ok').addEventListener('click', async () => {
      const newCode = wrap.querySelector('#rn-new-code').value.trim(), reason = wrap.querySelector('#rn-reason').value.trim();
      if (!newCode || /[.$#\[\]\/]/.test(newCode)) return E.showToast('新代碼格式不合法', 'error');
      if (newCode === oldCode || S.items[newCode]) return E.showToast('新代碼重複或未變更', 'error');
      if (!reason) return E.showToast('請填原因', 'error');

      const ts = serverNow(), logId = genId('LOGRN'), qId = genId('QRN'), updates = {};
      updates[`public_view/items/${newCode}`] = { ...it, code: newCode, updatedAt: ts };
      updates[`public_view/items/${oldCode}`] = null;

      Object.keys(S.boms || {}).forEach(outCode => {
        const cloned = JSON.parse(JSON.stringify(S.boms[outCode]));
        let touched = (outCode === oldCode);
        (cloned.steps || []).forEach(st => (st.inputs || []).forEach(inp => { if (inp.itemCode === oldCode) { inp.itemCode = newCode; touched = true; } }));
        if (touched) {
          if (outCode === oldCode) { cloned.outCode = newCode; updates[`public_view/boms/${newCode}`] = cloned; updates[`public_view/boms/${oldCode}`] = null; }
          else updates[`public_view/boms/${outCode}`] = cloned;
        }
      });
      Object.keys(S.schedules || {}).forEach(sid => { if (S.schedules[sid] && S.schedules[sid].itemCode === oldCode) updates[`public_view/schedules/${sid}/itemCode`] = newCode; });
      Object.keys(S.transactions || {}).forEach(txId => {
        const tx = S.transactions[txId];
        if (!tx) return;
        if (tx.itemCode === oldCode) updates[`public_view/transactions/${txId}/itemCode`] = newCode;
        if (Array.isArray(tx.consumedLots) && tx.consumedLots.some(c => c.itemCode === oldCode)) {
          updates[`public_view/transactions/${txId}/consumedLots`] = tx.consumedLots.map(c => c.itemCode === oldCode ? { ...c, itemCode: newCode } : c);
        }
      });

      const logRec = { logId, action: 'ITEM_RENAME', refTxId: `${oldCode} -> ${newCode}`, oldCode, newCode, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason, serverTime: ts };
      updates[`private_console/audit_logs/${logId}`] = logRec;
      updates[`private_console/sync_queue/${qId}`] = logRec;
      updates['private_console/sync_flags/itemsDirty'] = true;
      updates['private_console/sync_flags/mirrorDirty'] = true;

      try { await commitMultiPath(updates); wrap.remove(); E.showToast(`已更名：${oldCode} ➔ ${newCode}`, 'success'); renderAdminPanel(); }
      catch (err) { E.showToast('更名失敗：' + err.message, 'error'); }
    });
  }

  async function handleToggleArchiveItem(code) {
    const it = S.items[code];
    if (!it) return;
    const nextArchived = !it.archived, ts = serverNow(), logId = genId('LOGA'), qId = genId('QA');
    const logRec = { logId, action: 'ITEM_ARCHIVE', refTxId: code, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason: `${nextArchived ? '停用' : '啟用'} ${code}`, serverTime: ts };
    await commitMultiPath({ [`public_view/items/${code}/archived`]: nextArchived, [`public_view/items/${code}/updatedAt`]: ts, [`private_console/audit_logs/${logId}`]: logRec, [`private_console/sync_queue/${qId}`]: logRec, 'private_console/sync_flags/itemsDirty': true, 'private_console/sync_flags/mirrorDirty': true });
    E.showToast(`${code} 已${nextArchived ? '停用' : '啟用'}`);
    renderAdminPanel();
  }

  async function handleHardDeleteItem(code) {
    if (!E.getItemUsage(code).canHardDelete) return E.showToast('已有關聯紀錄，請改用停用', 'error');
    if (!confirm(`確定刪除未使用料號「${code}」？`)) return;
    const ts = serverNow(), logId = genId('LOGD'), qId = genId('QD');
    const logRec = { logId, action: 'ITEM_DELETE', refTxId: code, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason: `刪除 ${code}`, serverTime: ts };
    await commitMultiPath({ [`public_view/items/${code}`]: null, [`private_console/audit_logs/${logId}`]: logRec, [`private_console/sync_queue/${qId}`]: logRec, 'private_console/sync_flags/itemsDirty': true, 'private_console/sync_flags/mirrorDirty': true });
    E.showToast(`已刪除 ${code}`, 'success');
    renderAdminPanel();
  }

  function renderAdminWhitelist(box) {
    const entries = Object.keys(CState.whitelist || {}).map(k => ({ key: k, ...CState.whitelist[k] }));
    box.innerHTML = `
      <div class="card" style="margin-bottom:14px;">
        <h3>＋ 開通 Gmail 權限</h3>
        <form id="form-add-wl">
          <div class="form-row-2" style="grid-template-columns: 1.5fr 1fr 1fr auto; align-items:end;">
            <div><label>Gmail</label><input type="email" id="wl-email" class="input" required placeholder="user@gmail.com" /></div>
            <div><label>顯示代號</label><input type="text" id="wl-alias" class="input" required placeholder="如 現場-03" /></div>
            <div><label>角色</label><select id="wl-role" class="input"><option value="operator">操作員</option><option value="admin">管理員</option></select></div>
            <button type="submit" class="btn btn-primary">＋ 開通</button>
          </div>
        </form>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>Gmail</th><th>代號</th><th>角色</th><th>狀態</th><th>操作</th></tr></thead>
          <tbody>
            ${entries.map(u => `
              <tr>
                <td><strong>${E.escapeHtml(u.email)}</strong></td><td>${E.escapeHtml(u.alias)}</td>
                <td><span class="badge ${u.role === 'admin' ? 'badge-semi' : 'badge-blue'}">${u.role === 'admin' ? '管理員' : '操作員'}</span></td>
                <td><span class="badge ${u.active ? 'badge-green' : 'badge-red'}">${u.active ? '啟用' : '停權'}</span></td>
                <td>${u.email.toLowerCase() === S.auth.email.toLowerCase() ? '<span class="muted">目前帳號</span>' : `<button type="button" class="btn btn-outline btn-sm" data-toggle-wl="${E.escapeHtml(u.key)}">${u.active ? '停權' : '啟用'}</button>`}</td>
              </tr>`).join('')}
          </tbody>
        </table>
      </div>`;

    box.querySelector('#form-add-wl').addEventListener('submit', async e => {
      e.preventDefault();
      const email = box.querySelector('#wl-email').value.trim().toLowerCase(), alias = box.querySelector('#wl-alias').value.trim(), role = box.querySelector('#wl-role').value;
      const key = emailToKey(email), ts = serverNow(), logId = genId('LOGW');
      await commitMultiPath({ [`private_console/whitelist/${key}`]: { email, alias, role, active: true, addedAt: ts }, [`private_console/audit_logs/${logId}`]: { logId, action: 'WHITELIST_ADD', refTxId: email, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason: `開通 ${email}`, serverTime: ts } });
      E.showToast(`已開通 ${email}`, 'success');
      renderAdminPanel();
    });
    box.querySelectorAll('[data-toggle-wl]').forEach(btn => btn.addEventListener('click', async () => {
      const key = btn.dataset.toggleWl, u = CState.whitelist[key];
      if (!u) return;
      const nextActive = !u.active, ts = serverNow(), logId = genId('LOGW');
      await commitMultiPath({ [`private_console/whitelist/${key}/active`]: nextActive, [`private_console/audit_logs/${logId}`]: { logId, action: 'WHITELIST_TOGGLE', refTxId: u.email, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason: `${nextActive ? '啟用' : '停權'} ${u.email}`, serverTime: ts } });
      E.showToast(`${u.email} 已${nextActive ? '啟用' : '停權'}`);
      renderAdminPanel();
    }));
    scanAndEnhanceAllControls(box);
  }

  function renderAdminAudit(box) {
    const logs = Object.values(CState.auditLogs || {}).sort((a, b) => (b.serverTime || 0) - (a.serverTime || 0));
    box.innerHTML = `
      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>時間</th><th>動作</th><th>單號</th><th>Gmail</th><th>對象</th><th>說明</th></tr></thead>
          <tbody>
            ${logs.length === 0 ? `<tr><td colspan="6" class="empty-state">尚無紀錄</td></tr>` : logs.map(l => `
              <tr>
                <td>${E.formatDateTime(l.serverTime)}</td><td><span class="badge badge-blue">${E.escapeHtml(l.action)}</span></td>
                <td><code>${E.escapeHtml(l.refTxId || '--')}</code></td>
                <td><strong>${E.escapeHtml(l.operatorEmail)}</strong> <span class="muted">(${E.escapeHtml(l.operatorAlias)})</span></td>
                <td>${E.escapeHtml(l.customerOrTarget || '--')}</td><td>${E.escapeHtml(l.reason || '--')}</td>
              </tr>`).join('')}
          </tbody>
        </table>
      </div>`;
  }

  /* ==================== 7. 啟動與掛勾註冊 ==================== */
  function initConsole() {
    if (CState.initialized) return;
    CState.initialized = true;

    injectConsoleStyles();
    ensureFirebaseRefs();
    ensureCalendarShell();
    startGlobalDomEnhancer();
    enhancePublicBomCards();
    enhanceInventorySpecDisplay();
    renderGlobalReminderBanner();
    renderPublicCalendar();

    const loginBtn = document.getElementById('btn-login-console');
    const logoutBtn = document.getElementById('btn-logout-console');
    if (loginBtn) loginBtn.addEventListener('click', handleLoginClick);
    if (logoutBtn) logoutBtn.addEventListener('click', handleLogoutClick);

    if (!S.isDemoMode && S.authInstance) {
      S.authInstance.onAuthStateChanged(user => {
        if (user) verifyWhitelistedUser(user);
        else resetAuthState();
      });
    }

    E.registerConsoleHook(() => {
      scanAndEnhanceAllControls(document);
      enhanceInventorySpecDisplay();
      renderGlobalReminderBanner();
      renderPublicCalendar();

      if (!S.auth.isAuthorized) return;
      renderLedgerTableBody();
      checkAndAutoCloseSchedules();

      const masterSig = `${Object.keys(S.items || {}).length}:${Object.keys(S.boms || {}).length}`;
      const masterChanged = masterSig !== CState.lastMasterSig;
      if (masterChanged) CState.lastMasterSig = masterSig;

      const fieldCard = document.getElementById('field-form-card');
      if (masterChanged && fieldCard && !fieldCard.querySelector('input:focus, textarea:focus')) {
        renderFieldPanel();
      }

      if (S.auth.role === 'admin') {
        enhancePublicBomCards();
        if (CState.bomEditorOpen) renderBomLivePreview();
        else if (masterChanged) renderBomEditorContainer();

        if (S.ui.activeTab === 'admin') {
          if (CState.adminSubTab === 'schedules') {
            const addForm = document.getElementById('form-add-sched');
            const orderInp = document.getElementById('sc-order-no');
            if (masterChanged && addForm && orderInp && !orderInp.value && !addForm.querySelector('input:focus')) {
              renderAdminSchedules(document.getElementById('admin-sub-content'));
            } else {
              renderAdminSchedulesTable();
            }
          } else if (CState.adminSubTab === 'items') {
            const box = document.getElementById('admin-sub-content');
            if (box && !box.querySelector('input:focus, select:focus')) renderAdminItems(box);
          }
        }
      }
    });
  }

  if (document.readyState === 'complete') initConsole();
  else window.addEventListener('load', initConsole);

  return { handleLoginClick, handleLogoutClick, openOrderDetailModal, openEditOrderModal, openExcelImportModal, downloadExcelTemplate };
})();
