/**
 * 現場物料與多階製程管理系統 - 主控台、雙帳現場表單、公開出貨月曆與全站智慧工具 (V1 完整整合版: console.js)
 * ----------------------------------------------------------------------
 * 搭配 database.rules.json、Code.gs、engine.js，免修改 index.html、engine.js 與 style.css。
 * 全功能清單：
 * 1. Gmail 白名單驗證修正（彈窗完成立即驗證、防重複觸發、支援離線展示模式）。
 * 2. 公開出貨排程月曆＋7天前出貨提醒＋點擊檢視即時狀況（免登入，所有人皆可看）。
 * 3. 出貨排程自訂訂單號碼（非隨機）＋可隨時修改出貨日、出貨數、訂單號、備註與刪除。
 * 4. 雙帳登錄（🏬庫房帳 / 🏭現場帳）、批號級 WIP 併批、重工防二次扣料、完工直入庫房。
 * 5. 全站打字搜尋選單＋型號自動連動相符批號＋一鍵帶入全數餘量＋全站數字欄算式計算機（9*10 -> 90）。
 * 6. 流水帳快捷篩選、管理員「📅 改日期」、作廢取消與作廢重填沖銷。
 * 7. 多階 BOM 編輯器、BOM 卡片底部直接「↺ 版次歸回 v1 / ✏️ 修改 / 🗑️ 刪除」、料號增修更名刪。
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
    calMonth: nowDateObj.getMonth(), // 0-11
    calShowClosed: false,
    reminderCollapsed: false,
    listenersAttached: false,
    bomObserver: null,
    domObserver: null
  };

  /* ==================== 0. 注入主控台、搜尋選單與公開出貨月曆樣式 ==================== */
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
        max-height: 260px; overflow-y: auto; z-index: 180;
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

      /* 公開 7 天前出貨倒數提醒橫幅 */
      .ship-reminder-bar {
        background: linear-gradient(135deg, #fffbeb 0%, #fef3c7 100%);
        border: 2px solid #f59e0b; border-radius: 12px;
        padding: 12px 14px; margin: 0 0 16px;
        box-shadow: 0 4px 12px rgba(245, 158, 11, 0.12);
      }
      .ship-reminder-bar.has-overdue {
        background: linear-gradient(135deg, #fef2f2 0%, #fee2e2 100%);
        border-color: #ef4444;
      }
      .ship-reminder-head {
        display: flex; justify-content: space-between; align-items: center; gap: 10px; flex-wrap: wrap;
      }
      .ship-reminder-list {
        display: flex; gap: 8px; flex-wrap: wrap; margin-top: 10px;
      }
      .ship-reminder-pill {
        border: 1px solid rgba(15, 23, 42, 0.15); background: #fff; border-radius: 10px;
        padding: 6px 10px; font-size: 0.83rem; cursor: pointer;
        display: inline-flex; align-items: center; gap: 6px; transition: all 0.15s;
        color: var(--text); text-align: left;
      }
      .ship-reminder-pill:hover { transform: translateY(-1px); box-shadow: 0 4px 10px rgba(15, 23, 42, 0.12); border-color: var(--primary); }
      .ship-reminder-pill.light-RED { border-left: 4px solid #dc2626; }
      .ship-reminder-pill.light-YELLOW { border-left: 4px solid #d97706; }
      .ship-reminder-pill.light-GREEN { border-left: 4px solid #16a34a; }

      /* 公開出貨排程月曆 */
      .cal-toolbar {
        display: flex; justify-content: space-between; align-items: center; gap: 10px;
        flex-wrap: wrap; margin-bottom: 12px;
      }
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
      .cal-cell.is-today .cal-day-num {
        background: #2563eb; color: #fff; border-radius: 999px; padding: 1px 7px; font-size: 0.78rem;
      }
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
      .cal-ev.ev-CLOSED { background: #f1f5f9; border-color: #cbd5e1; color: #64748b; text-decoration: line-through; }
      .cal-ev-top { display: flex; justify-content: space-between; align-items: center; gap: 4px; font-weight: 800; }
      .cal-ev-sub { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-weight: 600; }
      body.mode-mobile .cal-grid { grid-template-columns: repeat(7, minmax(92px, 1fr)); }
      body.mode-mobile .cal-cell { min-height: 92px; padding: 4px; }

      /* 排程即時狀況檢視彈窗 */
      .detail-stat-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin: 10px 0; }
      @media (max-width: 520px) { .detail-stat-grid { grid-template-columns: 1fr; } }
      .detail-stat-box {
        background: var(--surface-alt); border: 1px solid var(--border); border-radius: 10px;
        padding: 9px 10px; text-align: center;
      }
      .detail-stat-box .lbl { font-size: 0.76rem; color: var(--muted); }
      .detail-stat-box .val { font-size: 1.15rem; font-weight: 800; margin-top: 2px; }
      .prog-track { height: 8px; background: #e2e8f0; border-radius: 999px; overflow: hidden; margin: 6px 0 10px; }
      .prog-fill { height: 100%; background: var(--primary); transition: width 0.2s; }

      /* BOM 積木編輯器與卡片管理列 */
      .bom-studio { margin-bottom: 18px; border: 2px solid #93c5fd; }
      .bom-studio-grid { display: grid; grid-template-columns: 1.35fr 0.85fr; gap: 16px; margin-top: 12px; }
      @media (max-width: 960px) { .bom-studio-grid { grid-template-columns: 1fr; } }
      body.mode-mobile .bom-studio-grid { grid-template-columns: 1fr; }
      .step-editor-card {
        background: var(--surface-alt); border: 1px solid #cbd5e1; border-radius: 12px;
        padding: 12px; margin-bottom: 12px;
      }
      .step-editor-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 10px; }
      .bom-inp-row { display: grid; grid-template-columns: 1fr 110px auto; gap: 8px; margin-bottom: 6px; align-items: center; }
      .bom-preview-box {
        background: #f8fafc; border: 1px dashed #94a3b8; border-radius: 12px; padding: 14px;
        position: sticky; top: 14px;
      }
      .preview-tree-item { border-left: 2px solid var(--primary); padding-left: 10px; margin: 6px 0 6px 8px; font-size: 0.86rem; }
      .bom-card-admin-bar {
        display: flex; justify-content: flex-end; gap: 8px; flex-wrap: wrap;
        margin-top: 12px; padding-top: 10px; border-top: 1px dashed var(--border);
      }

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
        background: #fff; border-radius: 14px; max-width: 560px; width: 100%;
        padding: 20px; box-shadow: 0 20px 50px rgba(0, 0, 0, 0.25);
        max-height: 90vh; overflow-y: auto;
      }
      .wms-modal h3 { margin: 0 0 8px; }
      .wms-modal-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 14px; flex-wrap: wrap; }
      .warn-callout {
        background: #fef2f2; border: 1px solid #fca5a5; color: #991b1b;
        border-radius: 8px; padding: 10px 12px; font-size: 0.86rem; margin: 10px 0;
      }
      .info-callout {
        background: #eff6ff; border: 1px solid #bfdbfe; color: #1e40af;
        border-radius: 8px; padding: 9px 12px; font-size: 0.84rem; margin: 8px 0;
      }
      .ok-callout {
        background: #dcfce7; border: 1px solid #86efac; color: #166534;
        border-radius: 8px; padding: 9px 12px; font-size: 0.86rem; margin: 8px 0;
      }
      .yellow-callout {
        background: #fef3c7; border: 1px solid #fcd34d; color: #92400e;
        border-radius: 8px; padding: 9px 12px; font-size: 0.86rem; margin: 8px 0;
      }
    `;
    document.head.appendChild(style);
  }

  /* ==================== 0.5 全站數字欄算式計算機（支援 9*10 -> 90，不依賴 eval） ==================== */
  function normalizeExpr(raw) {
    return String(raw == null ? '' : raw)
      .replace(/[×＊xX]/g, '*')
      .replace(/[÷／]/g, '/')
      .replace(/＋/g, '+')
      .replace(/[－—]/g, '-')
      .replace(/（/g, '(')
      .replace(/）/g, ')')
      .replace(/[＝=]+$/g, '')
      .replace(/\s+/g, '');
  }

  function hasMathOp(raw) {
    const s = normalizeExpr(raw);
    if (!s) return false;
    const body = s.replace(/^[+-]/, '');
    return /[+\-*/()]/.test(body) || /[=＝]$/.test(String(raw || '').trim());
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
        if (op === '/') {
          if (Math.abs(rhs) < 1e-12) return null;
          val = val / rhs;
        } else {
          val = val * rhs;
        }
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
    const raw = input.value;
    if (!hasMathOp(raw)) { tip.style.display = 'none'; return; }
    const val = evalMathExpr(raw);
    if (val === null) {
      tip.textContent = '🧮 算式尚未完成...';
      tip.style.background = '#9a3412';
    } else {
      tip.textContent = `🧮 = ${val}（按 Enter 或點空白套用）`;
      tip.style.background = '#1e3a8a';
    }
    const rect = input.getBoundingClientRect();
    tip.style.left = Math.max(8, rect.left) + 'px';
    tip.style.top = (rect.bottom + 4) + 'px';
    tip.style.display = 'block';
  }

  function hideCalcTip() {
    if (calcTipEl) calcTipEl.style.display = 'none';
  }

  function resolveMathInput(input) {
    if (!input) return true;
    const raw = input.value.trim();
    input.setCustomValidity('');
    if (!raw) return true;

    const val = evalMathExpr(raw);
    if (val === null) {
      input.setCustomValidity('請輸入正確的數字或算式（例如 9*10）');
      return false;
    }
    if (input.dataset.calcMin !== '' && val < Number(input.dataset.calcMin)) {
      input.value = String(val);
      input.setCustomValidity(`數值不可小於 ${input.dataset.calcMin}`);
      return false;
    }
    if (input.dataset.calcMax !== '' && val > Number(input.dataset.calcMax)) {
      input.value = String(val);
      input.setCustomValidity(`數值不可大於 ${input.dataset.calcMax}`);
      return false;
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
    if (!input || input.tagName !== 'INPUT') return;
    if (input.type !== 'number' || input.dataset.wmsCalc === '1') return;

    input.dataset.wmsCalc = '1';
    input.dataset.calcMin = input.getAttribute('min') || '';
    input.dataset.calcMax = input.getAttribute('max') || '';

    input.type = 'text';
    input.removeAttribute('min');
    input.removeAttribute('max');
    input.removeAttribute('step');
    input.autocomplete = 'off';
    if (!input.title) input.title = '支援直接輸入算式，例如 9*10 或 12*8+4';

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
      if (!form || !form.querySelectorAll) return;
      if (!resolveAllCalcInputs(form)) {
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
    let badge = '';
    let badgeCls = 'badge-raw';

    const bracketMatch = text.match(/^(.*?)［([^］]+)］$/);
    if (bracketMatch) {
      text = bracketMatch[1].trim();
      badge = bracketMatch[2].trim();
      if (/-\d/.test(badge)) badgeCls = 'badge-red';
      else if (/[1-9]/.test(badge)) badgeCls = 'badge-green';
      else badgeCls = 'badge-raw';
    } else {
      const parenMatch = text.match(/^(.*?)\s*\((RAW|SEMI|FG|已建BOM|尚未建檔)\)$/i);
      if (parenMatch) {
        text = parenMatch[1].trim();
        badge = parenMatch[2];
        const up = badge.toUpperCase();
        if (up === 'FG') badgeCls = 'badge-fg';
        else if (up === 'SEMI') badgeCls = 'badge-semi';
        else if (badge === '已建BOM') badgeCls = 'badge-green';
      }
    }

    let boldHead = text;
    let tail = '';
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
    const placeholder = config.placeholder || (allowCustom ? '選擇或直接輸入...' : '🔍 點擊選擇或輸入關鍵字...');
    const emptyHint = config.emptyHint || (allowCustom ? '尚無既有批號，可直接輸入新批號' : '查無符合的項目');
    const onChange = typeof config.onChange === 'function' ? config.onChange : null;

    container.innerHTML = `
      <div class="wms-combo">
        <input type="text"
          ${config.inputId ? `id="${E.escapeHtml(config.inputId)}"` : ''}
          class="input wms-combo-input ${E.escapeHtml(config.inputClass || '')}"
          placeholder="${E.escapeHtml(placeholder)}"
          ${config.required ? 'required' : ''}
          autocomplete="off" />
        <button type="button" class="wms-combo-clear hidden" title="清除並重搜">✕</button>
        <span class="wms-combo-arrow" title="展開全部清單">▼</span>
        <div class="wms-combo-menu hidden"></div>
      </div>`;

    const input = container.querySelector('.wms-combo-input');
    const clearBtn = container.querySelector('.wms-combo-clear');
    const arrowBtn = container.querySelector('.wms-combo-arrow');
    const menu = container.querySelector('.wms-combo-menu');

    let hlIndex = -1;
    let matchedCache = [];
    let justFocused = false;

    const findOpt = (v) => options.find(o => o.value === v);
    const syncClear = () => clearBtn.classList.toggle('hidden', !input.value || input.disabled);

    const setValueInternal = (val, silent = true, pickedOpt = null) => {
      currentVal = val != null ? String(val) : '';
      const opt = pickedOpt || findOpt(currentVal);
      input.value = allowCustom ? currentVal : (opt ? (opt.display || opt.value) : currentVal);
      syncClear();
      if (!silent && onChange) onChange(currentVal, opt || null);
    };

    const closeMenu = () => { menu.classList.add('hidden'); hlIndex = -1; };

    const renderMenu = (filterText) => {
      matchedCache = options.filter(o =>
        matchMultiKeywords(o.searchText || `${o.value} ${o.label || ''} ${o.sub || ''} ${o.badge || ''} ${o.display || ''}`, filterText)
      );
      hlIndex = -1;

      if (matchedCache.length === 0) {
        const msg = filterText
          ? (allowCustom ? `無相符既有批號（將直接使用您輸入的「${E.escapeHtml(filterText)}」）` : `查無符合「${E.escapeHtml(filterText)}」的項目`)
          : E.escapeHtml(emptyHint);
        menu.innerHTML = `<div class="wms-combo-empty">${msg}</div>`;
      } else {
        menu.innerHTML = matchedCache.slice(0, 100).map((o, idx) => {
          const head = o.label != null ? o.label : o.value;
          const sub = o.sub ? `<span class="muted">${E.escapeHtml(o.sub)}</span>` : '';
          const badge = o.badge ? `<span class="badge ${o.badgeCls || 'badge-raw'}">${E.escapeHtml(o.badge)}</span>` : '';
          return `
            <div class="wms-combo-opt ${o.value === currentVal ? 'selected' : ''}" data-cidx="${idx}">
              <span class="wms-combo-opt-left"><strong>${E.escapeHtml(head)}</strong>${sub}</span>
              ${badge}
            </div>`;
        }).join('');

        menu.querySelectorAll('.wms-combo-opt').forEach(item => {
          item.addEventListener('mousedown', e => {
            e.preventDefault();
            const picked = matchedCache[Number(item.dataset.cidx)];
            if (picked) {
              setValueInternal(picked.value, false, picked);
              closeMenu();
              input.dispatchEvent(new Event('input', { bubbles: true }));
            }
          });
        });
      }
      menu.classList.remove('hidden');
    };

    input.addEventListener('focus', () => { if (!input.disabled) { justFocused = true; input.select(); renderMenu(''); syncClear(); } });
    input.addEventListener('mouseup', e => { if (justFocused) { e.preventDefault(); justFocused = false; } });
    input.addEventListener('click', () => { if (!input.disabled && menu.classList.contains('hidden')) { input.select(); renderMenu(''); } });
    arrowBtn.addEventListener('mousedown', e => {
      e.preventDefault();
      if (input.disabled) return;
      if (menu.classList.contains('hidden')) { input.focus(); renderMenu(''); }
      else closeMenu();
    });
    input.addEventListener('input', () => {
      if (allowCustom) { currentVal = input.value.trim(); if (onChange) onChange(currentVal, findOpt(currentVal) || null); }
      renderMenu(input.value);
      syncClear();
    });
    input.addEventListener('keydown', e => {
      const isOpen = !menu.classList.contains('hidden');
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (!isOpen) renderMenu('');
        const items = menu.querySelectorAll('.wms-combo-opt');
        if (items.length > 0) {
          hlIndex = Math.min(items.length - 1, hlIndex + 1);
          items.forEach((el, i) => el.classList.toggle('active-hl', i === hlIndex));
          items[hlIndex].scrollIntoView({ block: 'nearest' });
        }
      } else if (e.key === 'ArrowUp' && isOpen) {
        e.preventDefault();
        const items = menu.querySelectorAll('.wms-combo-opt');
        if (items.length > 0) {
          hlIndex = Math.max(0, hlIndex - 1);
          items.forEach((el, i) => el.classList.toggle('active-hl', i === hlIndex));
          items[hlIndex].scrollIntoView({ block: 'nearest' });
        }
      } else if (e.key === 'Enter' && isOpen) {
        e.preventDefault();
        if (hlIndex >= 0 && matchedCache[hlIndex]) setValueInternal(matchedCache[hlIndex].value, false, matchedCache[hlIndex]);
        else if (!allowCustom && matchedCache.length > 0) setValueInternal(matchedCache[0].value, false, matchedCache[0]);
        else if (allowCustom) setValueInternal(input.value.trim(), false);
        closeMenu();
      } else if (e.key === 'Escape') {
        closeMenu();
        if (!allowCustom) setValueInternal(currentVal, true);
      }
    });
    clearBtn.addEventListener('mousedown', e => {
      e.preventDefault();
      input.value = '';
      if (allowCustom) { currentVal = ''; if (onChange) onChange('', null); }
      input.focus();
      renderMenu('');
      syncClear();
    });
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
    if (!select || select.tagName !== 'SELECT') return;
    if (select.dataset.wmsSearchEnhanced === '1' || !select.parentNode) return;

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
    input.placeholder = '🔍 點擊選擇或輸入關鍵字搜尋...';
    input.autocomplete = 'off';
    if (wasRequired) input.required = true;

    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'wms-combo-clear hidden';
    clearBtn.title = '清除並重搜';
    clearBtn.textContent = '✕';

    const arrow = document.createElement('span');
    arrow.className = 'wms-combo-arrow';
    arrow.textContent = '▼';

    const menu = document.createElement('div');
    menu.className = 'wms-combo-menu hidden';

    wrap.appendChild(input);
    wrap.appendChild(clearBtn);
    wrap.appendChild(arrow);
    wrap.appendChild(menu);

    let hlIndex = -1;
    let currentMatches = [];
    let isMenuOpen = false;
    let justFocused = false;

    const nativeValDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
    const getNativeVal = () => (nativeValDesc && nativeValDesc.get) ? nativeValDesc.get.call(select) : select.value;
    const setNativeVal = (v) => { if (nativeValDesc && nativeValDesc.set) nativeValDesc.set.call(select, v); else select.value = v; };
    const getSelectedOptionText = () => (select.selectedIndex >= 0 && select.options[select.selectedIndex]) ? select.options[select.selectedIndex].textContent.trim() : '';
    const updateClearVisibility = () => clearBtn.classList.toggle('hidden', !input.value || select.disabled);
    const syncFromSelect = () => {
      input.disabled = select.disabled;
      if (document.activeElement !== input) input.value = getSelectedOptionText();
      updateClearVisibility();
    };

    try {
      if (nativeValDesc && nativeValDesc.configurable) {
        Object.defineProperty(select, 'value', {
          configurable: true,
          get() { return getNativeVal(); },
          set(v) { setNativeVal(v); syncFromSelect(); }
        });
      }
    } catch {}

    const closeMenu = (restoreText = true) => {
      isMenuOpen = false;
      hlIndex = -1;
      menu.classList.add('hidden');
      if (restoreText) { input.value = getSelectedOptionText(); updateClearVisibility(); }
    };

    const commitOption = (val) => {
      const prevVal = getNativeVal();
      setNativeVal(val);
      input.value = getSelectedOptionText();
      closeMenu(false);
      updateClearVisibility();
      if (prevVal !== val) select.dispatchEvent(new Event('change', { bubbles: true }));
      select.dispatchEvent(new Event('input', { bubbles: true }));
    };

    const highlightItem = (idx) => {
      const items = menu.querySelectorAll('.wms-combo-opt');
      items.forEach(el => el.classList.remove('active-hl'));
      if (idx >= 0 && idx < items.length) {
        hlIndex = idx;
        items[idx].classList.add('active-hl');
        items[idx].scrollIntoView({ block: 'nearest' });
      }
    };

    const renderMenu = (filterText) => {
      const curVal = getNativeVal();
      const opts = Array.from(select.options).map(o => ({ value: o.value, text: o.textContent.trim(), disabled: o.disabled }));
      currentMatches = opts.filter(o => matchMultiKeywords(`${o.value} ${o.text}`, filterText));
      hlIndex = -1;

      if (currentMatches.length === 0) {
        menu.innerHTML = `<div class="wms-combo-empty">查無符合「${E.escapeHtml(filterText)}」的項目</div>`;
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
    arrow.addEventListener('mousedown', e => {
      e.preventDefault();
      if (select.disabled) return;
      if (!isMenuOpen) { input.focus(); renderMenu(''); }
      else closeMenu(true);
    });
    input.addEventListener('input', () => { renderMenu(input.value); updateClearVisibility(); });
    input.addEventListener('keydown', e => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (!isMenuOpen) renderMenu('');
        highlightItem(Math.min(currentMatches.length - 1, hlIndex + 1));
      } else if (e.key === 'ArrowUp' && isMenuOpen) {
        e.preventDefault();
        highlightItem(Math.max(0, hlIndex - 1));
      } else if (e.key === 'Enter' && isMenuOpen) {
        e.preventDefault();
        const pickIdx = hlIndex >= 0 ? hlIndex : (currentMatches.length > 0 ? 0 : -1);
        if (pickIdx >= 0 && currentMatches[pickIdx] && !currentMatches[pickIdx].disabled) commitOption(currentMatches[pickIdx].value);
      } else if (e.key === 'Escape') {
        closeMenu(true);
        input.blur();
      }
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

    const optObs = new MutationObserver(() => {
      syncFromSelect();
      if (isMenuOpen) renderMenu('');
    });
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
      mutations.forEach(m => {
        m.addedNodes.forEach(node => { if (node && node.nodeType === 1) scanAndEnhanceAllControls(node); });
      });
    });
    CState.domObserver.observe(document.body, { childList: true, subtree: true });
  }

  /* ==================== 0.7 智慧批號連動引擎、日期計算與通用工具 ==================== */
  function parseLocalYmd(ymd) {
    const m = String(ymd || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!m) return null;
    return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  }

  function formatLocalYmd(d) {
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function diffDaysFromToday(ymd) {
    const target = parseLocalYmd(ymd);
    if (!target) return null;
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    return Math.round((target.getTime() - today.getTime()) / 86400000);
  }

  function formatCountdownBadge(ymd, isClosed = false) {
    if (isClosed) return `<span class="badge badge-raw">已結案</span>`;
    const diff = diffDaysFromToday(ymd);
    if (diff === null) return '';
    if (diff < 0) return `<span class="badge badge-red">🚨 逾期 ${Math.abs(diff)} 天</span>`;
    if (diff === 0) return `<span class="badge badge-red">🔥 今天出貨</span>`;
    if (diff <= 7) return `<span class="badge badge-yellow">🔔 倒數 ${diff} 天</span>`;
    return `<span class="badge badge-blue">還有 ${diff} 天</span>`;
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
      if (qty > 0) posOpts.push(opt);
      else negOpts.push(opt);
    });

    posOpts.sort((a, b) => {
      if (a.value === 'INIT' || a.value === 'WH-INIT') return -1;
      if (b.value === 'INIT' || b.value === 'WH-INIT') return 1;
      return a.value.localeCompare(b.value);
    });

    if (includeHistory) {
      Object.keys(otherMap).sort().forEach(k => {
        if (!k.startsWith(`${itemCode}||`)) return;
        const lotNo = k.split('||')[1];
        const oQty = E.roundQty(otherMap[k]);
        if (seen.has(lotNo) || Math.abs(oQty) <= 0.0001) return;
        seen.add(lotNo);
        otherOpts.push({
          value: lotNo, label: lotNo, display: lotNo, qty: 0, isPrimaryPos: false,
          badge: `${otherLabel}餘 ${oQty}（${primaryLabel} 0）`, badgeCls: 'badge-blue',
          searchText: `${lotNo} ${itemCode} ${otherLabel}`.toLowerCase()
        });
      });

      Object.values(S.transactions || {})
        .filter(tx => tx && tx.status === 'ACTIVE' && tx.itemCode === itemCode && tx.lotNo)
        .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
        .forEach(tx => {
          if (seen.has(tx.lotNo)) return;
          seen.add(tx.lotNo);
          histOpts.push({
            value: tx.lotNo, label: tx.lotNo, display: tx.lotNo, qty: 0, isPrimaryPos: false,
            badge: `歷史批號（${primaryLabel} 0）`, badgeCls: 'badge-raw',
            searchText: `${tx.lotNo} ${itemCode} 歷史`.toLowerCase()
          });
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
  function serverNow() {
    if (!S.isDemoMode && typeof firebase !== 'undefined' && firebase.database && firebase.database.ServerValue) {
      return firebase.database.ServerValue.TIMESTAMP;
    }
    return Date.now();
  }
  function ensureFirebaseRefs() {
    if (S.isDemoMode || typeof firebase === 'undefined' || !firebase.apps || !firebase.apps.length) return;
    if (!S.db) S.db = firebase.database();
    if (!S.authInstance) S.authInstance = firebase.auth();
  }
  function formatLocationFlow(tx) {
    const effType = tx.txType === 'REVERSAL' ? tx.reversalOfType : tx.txType;
    if (effType === 'TRANSFER') return tx.transferDir === 'WH_TO_FLOOR' ? '🏬庫房➔🏭現場' : '🏭現場➔🏬庫房';
    if (effType === 'WORKLOG') return (tx.isFinalStep && tx.location === 'WH') ? '🏭加工➔🏬直入庫房' : '🏭現場';
    return tx.location === 'WH' ? '🏬庫房' : '🏭現場';
  }
  function formatOrderTag(tx) {
    if (tx.schedId) return `訂單:${tx.schedId}`;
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
        if (!val) { E.showToast('請務必填寫原因以保留操作履歷', 'error'); input.focus(); return; }
        close(val);
      });
    });
  }

  /* ==================== 1. Gmail 白名單驗證與權限解鎖 ==================== */
  function applyAuthUi() {
    const isAuth = S.auth.isAuthorized;
    const isAdmin = isAuth && S.auth.role === 'admin';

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

    if (isAuth) {
      mountConsolePanels();
      attachPrivateListeners();
    } else {
      enhancePublicBomCards();
    }
    renderPublicCalendar();
  }

  function attachPrivateListeners() {
    if (CState.listenersAttached) return;
    CState.listenersAttached = true;

    if (S.isDemoMode) {
      if (Object.keys(CState.whitelist).length === 0) {
        CState.whitelist = {
          'demo,admin@gmail,com': { email: 'demo.admin@gmail.com', alias: '管理員-展示', role: 'admin', active: true, addedAt: Date.now() - 86400000 },
          'operator01@gmail,com': { email: 'operator01@gmail.com', alias: '現場-02', role: 'operator', active: true, addedAt: Date.now() - 43200000 }
        };
      }
      if (Object.keys(CState.auditLogs).length === 0) {
        CState.auditLogs = {
          'LOG-D1': { logId: 'LOG-D1', action: 'TX_CREATE', refTxId: 'TX-D1', operatorEmail: 'demo.admin@gmail.com', operatorAlias: '倉管-01', customerOrTarget: '供應商甲', reason: '外部進貨至庫房', serverTime: Date.now() - 500000 }
        };
      }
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
    const exactEmail = user.email;
    const emailLower = exactEmail.trim().toLowerCase();
    if (S.auth.isAuthorized && S.auth.email.toLowerCase() === emailLower) return;
    if (CState.isVerifyingAuth) return;
    CState.isVerifyingAuth = true;

    ensureFirebaseRefs();
    const key = emailToKey(emailLower);

    try {
      const snap = await S.db.ref(`private_console/whitelist/${key}`).once('value');
      const rec = snap.val();
      if (rec && rec.active === true && (rec.role === 'admin' || rec.role === 'operator')) {
        S.auth = {
          user, isAuthorized: true, role: rec.role,
          alias: rec.alias || user.displayName || emailLower.split('@')[0], email: exactEmail
        };
        applyAuthUi();
        E.showToast(`歡迎回到主控台：${S.auth.alias}（${rec.role === 'admin' ? '管理員' : '操作員'}）`, 'success');
      } else {
        if (S.authInstance) await S.authInstance.signOut();
        resetAuthState();
        alert(`帳號待管理員開通！\n\n您的 Gmail：${exactEmail}\n系統鍵值：${key}\n\n請確認 Firebase Realtime Database 的 private_console/whitelist/${key} 已建立且 active 為布林值 true。`);
      }
    } catch (err) {
      if (S.authInstance) await S.authInstance.signOut();
      resetAuthState();
      E.showToast('驗證白名單失敗：' + err.message, 'error');
    } finally {
      CState.isVerifyingAuth = false;
    }
  }

  function resetAuthState() {
    S.auth = { user: null, isAuthorized: false, role: 'public', alias: '', email: '' };
    CState.listenersAttached = false;
    CState.mounted = false;
    applyAuthUi();
  }

  async function handleLoginClick() {
    if (S.isDemoMode) {
      S.auth = { user: { email: 'demo.admin@gmail.com' }, isAuthorized: true, role: 'admin', alias: '管理員-展示', email: 'demo.admin@gmail.com' };
      applyAuthUi();
      E.showToast('已進入展示主控台（管理員權限）', 'success');
      return;
    }
    ensureFirebaseRefs();
    if (!S.authInstance) return E.showToast('Firebase Auth 尚未就緒，請重新整理網頁', 'error');

    const provider = new firebase.auth.GoogleAuthProvider();
    provider.setCustomParameters({ prompt: 'select_account' });
    try {
      const result = await S.authInstance.signInWithPopup(provider);
      if (result && result.user) await verifyWhitelistedUser(result.user);
    } catch (err) {
      if (err.code === 'auth/popup-blocked') await S.authInstance.signInWithRedirect(provider);
      else if (err.code !== 'auth/popup-closed-by-user' && err.code !== 'auth/cancelled-popup-request') {
        E.showToast('Google 登入失敗：' + err.message, 'error');
      }
    }
  }

  async function handleLogoutClick() {
    ensureFirebaseRefs();
    if (!S.isDemoMode && S.authInstance) await S.authInstance.signOut();
    resetAuthState();
    E.showToast('已登出主控台，切回公開檢視模式');
  }

  /* ==================== 2. 統一原子寫入層 ==================== */
  async function commitMultiPath(updates) {
    if (S.isDemoMode) {
      Object.keys(updates).forEach(path => applyDemoPath(path, updates[path]));
      E.recomputeAndRender();
      return;
    }
    ensureFirebaseRefs();
    await S.db.ref().update(updates);
  }

  function applyDemoPath(path, val) {
    const parts = path.split('/').filter(Boolean);
    const rootMap = {
      public_view: { items: S.items, boms: S.boms, transactions: S.transactions, schedules: S.schedules, meta: { processes: S.processes } },
      private_console: { whitelist: CState.whitelist, audit_logs: CState.auditLogs, sync_queue: {}, sync_flags: {} }
    };
    let cur = rootMap;
    for (let i = 0; i < parts.length - 1; i++) {
      const p = parts[i];
      if (!cur[p] || typeof cur[p] !== 'object') cur[p] = {};
      cur = cur[p];
    }
    const last = parts[parts.length - 1];
    if (val === null) delete cur[last];
    else cur[last] = val;
  }

  /* ==================== 2.5 公開出貨排程月曆 ＋ 7 天前提醒 ＋ 點擊檢視即時狀況 ==================== */
  function ensureCalendarShell() {
    // 1. 桌面版導覽列加入公開「📅 出貨月曆」分頁按鈕（免登入所有人皆可見）
    if (!document.querySelector('.nav-tab[data-tab="calendar"]')) {
      const refNav = document.querySelector('.nav-tab[data-tab="readiness"]') || document.querySelector('.nav-tab');
      if (refNav && refNav.parentNode) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'nav-tab';
        btn.dataset.tab = 'calendar';
        btn.textContent = '📅 出貨月曆';
        btn.addEventListener('click', () => {
          E.setActiveTab('calendar');
          renderPublicCalendar();
        });
        refNav.parentNode.insertBefore(btn, refNav.nextSibling);
      }
    }

    // 2. 手機版底部導覽列若存在，同步加入公開月曆按鈕
    if (!document.querySelector('.mnav-btn[data-tab="calendar"]')) {
      const refMnav = document.querySelector('.mnav-btn[data-tab="readiness"]');
      if (refMnav && refMnav.parentNode) {
        const mbtn = document.createElement('button');
        mbtn.type = 'button';
        mbtn.className = 'mnav-btn';
        mbtn.dataset.tab = 'calendar';
        mbtn.innerHTML = '<span>📅</span><span>月曆</span>';
        mbtn.addEventListener('click', () => {
          E.setActiveTab('calendar');
          renderPublicCalendar();
        });
        refMnav.parentNode.insertBefore(mbtn, refMnav.nextSibling);
      }
    }

    // 3. 建立公開「#panel-calendar」分頁面板
    if (!document.getElementById('panel-calendar')) {
      const refPanel = document.getElementById('panel-readiness') || document.getElementById('panel-inventory');
      if (refPanel && refPanel.parentNode) {
        const sec = document.createElement('section');
        sec.id = 'panel-calendar';
        sec.className = 'tab-panel';
        refPanel.parentNode.insertBefore(sec, refPanel.nextSibling);
      }
    }

    // 4. 在主畫面最上方插入公開的「7天前出貨提醒橫幅」容器
    if (!document.getElementById('public-ship-reminder-bar')) {
      const firstPanel = document.getElementById('panel-inventory') || document.querySelector('.tab-panel');
      if (firstPanel && firstPanel.parentNode) {
        const bar = document.createElement('div');
        bar.id = 'public-ship-reminder-bar';
        bar.className = 'hidden';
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
    const remaining = E.roundQty(Math.max(0, qty - shippedQty));
    const isClosed = sc.status === 'CLOSED' || remaining <= 0.0001;
    const diffDays = diffDaysFromToday(sc.dueDate);

    let light = 'CLOSED';
    let shortTag = '已結案';
    if (!isClosed) {
      if (readiness) {
        light = readiness.light;
        shortTag = light === 'GREEN' ? '足夠' : (light === 'YELLOW' ? '風險' : `不足(可出${readiness.maxShippable})`);
      } else {
        const totalAvail = E.roundQty(((S.computed.whStock && S.computed.whStock[sc.itemCode]) || 0) + ((S.computed.stock && S.computed.stock[sc.itemCode]) || 0));
        light = totalAvail >= remaining ? 'GREEN' : 'RED';
        shortTag = light === 'GREEN' ? '足夠' : '不足';
      }
    }

    return { sc, readiness, qty, shippedQty, remaining, isClosed, diffDays, light, shortTag };
  }

  function getUpcomingReminderPacks() {
    return Object.keys(S.schedules || {})
      .map(id => getScheduleStatusPack(id))
      .filter(p => p && !p.isClosed && p.diffDays !== null && p.diffDays <= 7)
      .sort((a, b) => (a.diffDays - b.diffDays) || ((Number(a.sc.priority) || 50) - (Number(b.sc.priority) || 50)));
  }

  function renderGlobalReminderBanner() {
    ensureCalendarShell();
    const host = document.getElementById('public-ship-reminder-bar');
    if (!host) return;

    const upcoming = getUpcomingReminderPacks();
    if (upcoming.length === 0) {
      host.classList.add('hidden');
      host.innerHTML = '';
      return;
    }

    const overdueCount = upcoming.filter(p => p.diffDays < 0).length;
    const redCount = upcoming.filter(p => p.light === 'RED').length;
    const lightIco = { GREEN: '🟢', YELLOW: '🟡', RED: '🔴', CLOSED: '⚪' };

    host.classList.remove('hidden');
    host.innerHTML = `
      <div class="ship-reminder-bar ${overdueCount > 0 ? 'has-overdue' : ''}">
        <div class="ship-reminder-head">
          <div>
            <strong>${overdueCount > 0 ? '🚨 出貨逾期／7 天內出貨提醒' : '🔔 7 天內即將出貨提醒'}</strong>
            <span class="muted" style="margin-left:6px; color:inherit;">
              共 <strong>${upcoming.length}</strong> 筆待出訂單${overdueCount > 0 ? `（含逾期 ${overdueCount} 筆）` : ''}${redCount > 0 ? `，其中 <strong>${redCount}</strong> 筆庫存不足！` : '，點擊任一筆可檢視詳細狀況'}
            </span>
          </div>
          <div style="display:flex; gap:6px; align-items:center;">
            <button type="button" class="btn btn-primary btn-sm" id="btn-jump-calendar-top">📅 開啟出貨月曆</button>
            <button type="button" class="btn btn-outline btn-sm" id="btn-toggle-rem-fold">${CState.reminderCollapsed ? '展開明細' : '收合'}</button>
          </div>
        </div>
        ${CState.reminderCollapsed ? '' : `
          <div class="ship-reminder-list">
            ${upcoming.map(p => {
              const dTxt = p.diffDays < 0 ? `逾期${Math.abs(p.diffDays)}天` : (p.diffDays === 0 ? '今天出貨' : `倒數${p.diffDays}天`);
              return `
                <button type="button" class="ship-reminder-pill light-${p.light}" data-open-sched="${E.escapeHtml(p.sc.schedId)}">
                  <span>${lightIco[p.light] || '📌'}</span>
                  <strong>${E.escapeHtml(p.sc.schedId)}</strong>
                  <span>${E.escapeHtml(p.sc.itemCode)} × ${p.remaining}</span>
                  <span class="badge ${p.diffDays <= 0 ? 'badge-red' : 'badge-yellow'}">${dTxt} (${E.escapeHtml(p.sc.dueDate.slice(5))})</span>
                  <span class="badge ${p.light === 'GREEN' ? 'badge-green' : (p.light === 'YELLOW' ? 'badge-yellow' : 'badge-red')}">${E.escapeHtml(p.shortTag)}</span>
                </button>`;
            }).join('')}
          </div>`}
      </div>`;

    host.querySelector('#btn-jump-calendar-top').addEventListener('click', () => {
      E.setActiveTab('calendar');
      renderPublicCalendar();
    });
    host.querySelector('#btn-toggle-rem-fold').addEventListener('click', () => {
      CState.reminderCollapsed = !CState.reminderCollapsed;
      renderGlobalReminderBanner();
    });
    host.querySelectorAll('[data-open-sched]').forEach(btn => {
      btn.addEventListener('click', () => openScheduleDetailModal(btn.dataset.openSched));
    });
  }

  function renderPublicCalendar() {
    ensureCalendarShell();
    const panel = document.getElementById('panel-calendar');
    if (!panel) return;

    const year = CState.calYear;
    const month = CState.calMonth;
    const firstDay = new Date(year, month, 1);
    const startOffset = firstDay.getDay(); // 0=日
    const gridStart = new Date(year, month, 1 - startOffset);
    const todayStr = formatLocalYmd(new Date());

    // 依日期分組所有排程
    const byDate = {};
    Object.keys(S.schedules || {}).forEach(id => {
      const pack = getScheduleStatusPack(id);
      if (!pack) return;
      if (pack.isClosed && !CState.calShowClosed) return;
      const d = pack.sc.dueDate || '';
      if (!byDate[d]) byDate[d] = [];
      byDate[d].push(pack);
    });
    Object.keys(byDate).forEach(d => {
      byDate[d].sort((a, b) => (Number(a.sc.priority) || 50) - (Number(b.sc.priority) || 50));
    });

    const cellsHtml = [];
    const dows = ['日', '一', '二', '三', '四', '五', '六'];
    dows.forEach((lbl, i) => {
      cellsHtml.push(`<div class="cal-dow ${i === 0 ? 'sun' : (i === 6 ? 'sat' : '')}">週${lbl}</div>`);
    });

    const lightIco = { GREEN: '🟢', YELLOW: '🟡', RED: '🔴', CLOSED: '⚪' };
    for (let i = 0; i < 42; i++) {
      const cellDate = new Date(gridStart.getFullYear(), gridStart.getMonth(), gridStart.getDate() + i);
      const ymd = formatLocalYmd(cellDate);
      const isOtherMonth = cellDate.getMonth() !== month;
      const isToday = ymd === todayStr;
      const diff = diffDaysFromToday(ymd);
      const dayPacks = byDate[ymd] || [];
      const hasOpenInWeek = diff !== null && diff >= 0 && diff <= 7 && dayPacks.some(p => !p.isClosed);

      const evsHtml = dayPacks.map(p => {
        const bell = (!p.isClosed && p.diffDays !== null && p.diffDays <= 7)
          ? (p.diffDays < 0 ? '🚨' : '🔔')
          : '';
        return `
          <button type="button" class="cal-ev ev-${p.light}" data-cal-sched="${E.escapeHtml(p.sc.schedId)}" title="點擊檢視 ${E.escapeHtml(p.sc.schedId)} 即時狀況">
            <div class="cal-ev-top">
              <span>${lightIco[p.light] || ''}${bell} ${E.escapeHtml(p.sc.schedId)}</span>
              <span>${p.isClosed ? '結案' : p.shortTag}</span>
            </div>
            <div class="cal-ev-sub">${E.escapeHtml(p.sc.itemCode)}｜欠 ${p.remaining}/${p.qty}</div>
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

    const upcoming = getUpcomingReminderPacks();
    const isAdmin = S.auth.isAuthorized && S.auth.role === 'admin';

    panel.innerHTML = `
      <div class="panel-header">
        <div>
          <h2>📅 公開出貨排程月曆（全員可查閱）</h2>
          <p class="muted">自動於出貨日 1 週前標示提醒，並即時顯示全廠備料是否足夠；點選月曆上任一訂單可檢視庫房／現場與缺料詳情。</p>
        </div>
        ${isAdmin ? `<button type="button" class="btn btn-primary btn-sm" id="btn-cal-goto-admin-sched">＋ 管理／新增排程</button>` : ''}
      </div>

      <div class="card" style="margin-bottom:14px;">
        <div class="cal-toolbar">
          <div class="cal-nav-group">
            <button type="button" class="btn btn-outline btn-sm" id="btn-cal-prev">◀ 上個月</button>
            <div class="cal-month-title">${year} 年 ${month + 1} 月</div>
            <button type="button" class="btn btn-outline btn-sm" id="btn-cal-next">下個月 ▶</button>
            <button type="button" class="btn btn-outline btn-sm" id="btn-cal-today">回到今天</button>
          </div>
          <div class="cal-legend">
            <span>🟢 足夠（含損耗）</span>
            <span>🟡 理論夠/損耗風險</span>
            <span>🔴 缺料不足</span>
            <span>🔔 7天內提醒</span>
            <label style="display:inline-flex; align-items:center; gap:5px; cursor:pointer; color:var(--text); font-weight:700;">
              <input type="checkbox" id="chk-cal-closed" ${CState.calShowClosed ? 'checked' : ''} /> 顯示已結案
            </label>
          </div>
        </div>

        <div class="cal-grid-wrap">
          <div class="cal-grid">${cellsHtml.join('')}</div>
        </div>
      </div>

      <div class="card">
        <h3 style="margin:0 0 8px;">🔔 一週內即將出貨／已逾期清單（共 ${upcoming.length} 筆）</h3>
        ${upcoming.length === 0
          ? `<div class="muted">未來 7 天內目前沒有待出貨排程。</div>`
          : `<div class="table-wrap">
              <table class="data-table">
                <thead><tr><th>訂單號碼</th><th>預計出貨日</th><th>倒數提醒</th><th>型號</th><th class="num">已出 / 排程（欠數）</th><th>出貨數評估</th><th>操作</th></tr></thead>
                <tbody>
                  ${upcoming.map(p => `
                    <tr>
                      <td><strong>${E.escapeHtml(p.sc.schedId)}</strong></td>
                      <td><strong>${E.escapeHtml(p.sc.dueDate)}</strong></td>
                      <td>${formatCountdownBadge(p.sc.dueDate, false)}</td>
                      <td><strong>${E.escapeHtml(p.sc.itemCode)}</strong> <span class="muted">${E.escapeHtml((S.items[p.sc.itemCode] && S.items[p.sc.itemCode].name) || '')}</span></td>
                      <td class="num">${p.shippedQty} / ${p.qty}（<strong>欠 ${p.remaining}</strong>）</td>
                      <td><span class="badge ${p.light === 'GREEN' ? 'badge-green' : (p.light === 'YELLOW' ? 'badge-yellow' : 'badge-red')}">${lightIco[p.light]} ${E.escapeHtml(p.shortTag)}</span></td>
                      <td><button type="button" class="btn btn-outline btn-sm" data-cal-sched="${E.escapeHtml(p.sc.schedId)}">🔍 檢視狀況</button></td>
                    </tr>`).join('')}
                </tbody>
              </table>
            </div>`}
      </div>`;

    panel.querySelector('#btn-cal-prev').addEventListener('click', () => {
      CState.calMonth--;
      if (CState.calMonth < 0) { CState.calMonth = 11; CState.calYear--; }
      renderPublicCalendar();
    });
    panel.querySelector('#btn-cal-next').addEventListener('click', () => {
      CState.calMonth++;
      if (CState.calMonth > 11) { CState.calMonth = 0; CState.calYear++; }
      renderPublicCalendar();
    });
    panel.querySelector('#btn-cal-today').addEventListener('click', () => {
      const t = new Date();
      CState.calYear = t.getFullYear();
      CState.calMonth = t.getMonth();
      renderPublicCalendar();
    });
    panel.querySelector('#chk-cal-closed').addEventListener('change', e => {
      CState.calShowClosed = e.target.checked;
      renderPublicCalendar();
    });
    const gotoAdmin = panel.querySelector('#btn-cal-goto-admin-sched');
    if (gotoAdmin) {
      gotoAdmin.addEventListener('click', () => {
        CState.adminSubTab = 'schedules';
        E.setActiveTab('admin');
        renderAdminPanel();
      });
    }
    panel.querySelectorAll('[data-cal-sched]').forEach(btn => {
      btn.addEventListener('click', () => openScheduleDetailModal(btn.dataset.calSched));
    });
  }

  function openScheduleDetailModal(schedId) {
    const pack = getScheduleStatusPack(schedId);
    if (!pack) return E.showToast('找不到此筆出貨排程', 'error');

    const { sc, readiness, qty, shippedQty, remaining, isClosed, light } = pack;
    const item = S.items[sc.itemCode] || {};
    const unit = item.unit || '';
    const whQty = E.roundQty((S.computed.whStock && S.computed.whStock[sc.itemCode]) || 0);
    const flQty = E.roundQty((S.computed.stock && S.computed.stock[sc.itemCode]) || 0);
    const totalFg = E.roundQty(whQty + flQty);
    const pct = qty > 0 ? Math.min(100, Math.round((shippedQty / qty) * 100)) : 0;

    const whLots = getAvailableLotsForItem(sc.itemCode, 'WH');
    const flLots = getAvailableLotsForItem(sc.itemCode, 'FLOOR');
    const wipLots = E.getBomStepWipLots(sc.itemCode);

    const relatedTxs = Object.values(S.transactions || {})
      .filter(tx => tx && tx.status === 'ACTIVE' && tx.txType !== 'REVERSAL' && tx.schedId === schedId)
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

    let verdictHtml = '';
    if (isClosed) {
      verdictHtml = `<div class="ok-callout">✅ <strong>本訂單已結案</strong>（累積已出貨 ${shippedQty} / 排程 ${qty} ${E.escapeHtml(unit)}）。</div>`;
    } else if (light === 'GREEN') {
      verdictHtml = `<div class="ok-callout">🟢 <strong>出貨數足夠（含製程不良率緩衝）</strong>！全廠備料可完整滿足本筆待出欠數 <strong>${remaining}</strong> ${E.escapeHtml(unit)}。</div>`;
    } else if (light === 'YELLOW') {
      verdictHtml = `<div class="yellow-callout">🟡 <strong>理論足夠，但計入不良率有缺口風險</strong>！含損耗預估最多可穩出 <strong>${readiness ? readiness.maxShippable : 0}</strong> / 欠 ${remaining} ${E.escapeHtml(unit)}，建議提前備料。</div>`;
    } else {
      verdictHtml = `<div class="warn-callout">🔴 <strong>出貨數不足（明確缺料）</strong>！計入先出排程與損耗後，最多僅可先出 <strong>${readiness ? readiness.maxShippable : 0}</strong> / 欠 ${remaining} ${E.escapeHtml(unit)}。</div>`;
    }

    const shortKeys = readiness ? Object.keys(readiness.scrapShortages || {}) : [];
    const shortageHtml = shortKeys.length > 0
      ? `<div class="warn-callout" style="margin-top:8px;">
          <strong>📦 底層缺料明細（已扣除更早出貨之排程）：</strong>
          <ul style="margin:6px 0 0 18px; padding:0;">
            ${shortKeys.map(code => {
              const nm = (S.items[code] && S.items[code].name) || code;
              const sQ = readiness.scrapShortages[code];
              const tQ = readiness.theoShortages[code] || 0;
              return `<li><strong>${E.escapeHtml(code)}</strong>（${E.escapeHtml(nm)}）：含損耗缺 <strong>${sQ}</strong>（純理論缺 ${tQ}）</li>`;
            }).join('')}
          </ul>
        </div>`
      : '';

    const isAdmin = S.auth.isAuthorized && S.auth.role === 'admin';
    const wrap = document.createElement('div');
    wrap.className = 'wms-modal-backdrop';
    wrap.innerHTML = `
      <div class="wms-modal">
        <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px;">
          <div>
            <h3 style="margin:0;">📋 訂單排程狀況：${E.escapeHtml(sc.schedId)}</h3>
            <div class="muted" style="margin-top:3px;">
              預計出貨日：<strong>${E.escapeHtml(sc.dueDate)}</strong> ${formatCountdownBadge(sc.dueDate, isClosed)} ｜ 優先序：P${sc.priority || 1}
            </div>
          </div>
          <button type="button" class="btn btn-outline btn-sm" id="sd-close-x">✕</button>
        </div>

        <div style="margin-top:10px; font-size:0.95rem;">
          型號：<strong>${E.escapeHtml(sc.itemCode)}</strong> — ${E.escapeHtml(item.name || '')}
          ${sc.note ? `<div class="muted">備註：${E.escapeHtml(sc.note)}</div>` : ''}
        </div>

        <div style="margin-top:8px;">
          <div style="display:flex; justify-content:space-between; font-size:0.82rem;">
            <span>出貨進度：已出 <strong>${shippedQty}</strong> / 排程 <strong>${qty}</strong> ${E.escapeHtml(unit)}</span>
            <span>待出欠數：<strong>${remaining}</strong>（${pct}%）</span>
          </div>
          <div class="prog-track"><div class="prog-fill" style="width:${pct}%;"></div></div>
        </div>

        ${verdictHtml}

        <div class="detail-stat-grid">
          <div class="detail-stat-box"><div class="lbl">🏬 庫房現貨</div><div class="val">${whQty}</div></div>
          <div class="detail-stat-box"><div class="lbl">🏭 現場現貨</div><div class="val">${flQty}</div></div>
          <div class="detail-stat-box"><div class="lbl">📊 全廠現貨合計</div><div class="val">${totalFg}</div></div>
        </div>

        ${shortageHtml}

        <div style="font-size:0.84rem; margin-top:10px; display:flex; flex-direction:column; gap:6px;">
          <div>
            <strong>🏬 庫房批號：</strong>
            ${whLots.length ? whLots.map(l => `<span class="lot-pill" style="background:#eff6ff; border-color:#93c5fd;">${E.escapeHtml(l.lotNo)}(${l.qty})</span>`).join(' ') : '<span class="muted">無</span>'}
          </div>
          <div>
            <strong>🏭 現場批號：</strong>
            ${flLots.length ? flLots.map(l => `<span class="lot-pill">${E.escapeHtml(l.lotNo)}(${l.qty})</span>`).join(' ') : '<span class="muted">無</span>'}
          </div>
          <div>
            <strong>⚙️ 站間在製品 (WIP)：</strong>
            ${wipLots.length ? wipLots.map(w => `<span class="wip-pill">${E.escapeHtml(w.stepLabel)}[${E.escapeHtml(w.lotNo)}]: ${w.qty}</span>`).join(' ') : '<span class="muted">無</span>'}
          </div>
          ${readiness && readiness.wipUsedLog && readiness.wipUsedLog.length
            ? `<div class="muted">💡 齊料評估已納入站間 WIP：${E.escapeHtml(readiness.wipUsedLog.join('、'))}</div>`
            : ''}
        </div>

        <div style="margin-top:12px; padding-top:10px; border-top:1px dashed var(--border);">
          <strong style="font-size:0.86rem;">🚚 本訂單關聯出貨／入庫紀錄（${relatedTxs.length} 筆）</strong>
          ${relatedTxs.length === 0
            ? `<div class="muted" style="margin-top:4px;">尚無綁定此訂單的出貨或完工入庫紀錄。</div>`
            : `<ul style="margin:6px 0 0 18px; padding:0; font-size:0.82rem;">
                ${relatedTxs.map(t => `<li>${E.escapeHtml(t.txDate)}｜${E.escapeHtml(formatLocationFlow(t))}｜數量 <strong>${t.goodQty}</strong>｜批號 <code>${E.escapeHtml(t.lotNo || '--')}</code>（${E.escapeHtml(t.txId)}）</li>`).join('')}
              </ul>`}
        </div>

        <div class="wms-modal-actions">
          ${isAdmin ? `<button type="button" class="btn btn-primary" id="sd-admin-edit">✏️ 修改出貨日／數量</button>` : ''}
          <button type="button" class="btn btn-outline" id="sd-close-btn">關閉</button>
        </div>
      </div>`;

    document.body.appendChild(wrap);
    const close = () => wrap.remove();
    wrap.querySelector('#sd-close-x').addEventListener('click', close);
    wrap.querySelector('#sd-close-btn').addEventListener('click', close);
    wrap.addEventListener('click', e => { if (e.target === wrap) close(); });

    const editBtn = wrap.querySelector('#sd-admin-edit');
    if (editBtn) {
      editBtn.addEventListener('click', () => {
        close();
        openEditScheduleModal(schedId);
      });
    }
  }

  /* ==================== [第 1 部分結束，請將第 2 部分緊接貼在下方] ==================== */
                     /* ==================== 3. 雙帳與智慧批號現場登錄表單 ==================== */
  function mountConsolePanels() {
    if (!CState.mounted) {
      CState.mounted = true;
      renderFieldPanel();
      renderLedgerPanel();
      if (S.auth.role === 'admin') {
        renderBomEditorContainer();
        enhancePublicBomCards();
        renderAdminPanel();
      }
    } else {
      renderLedgerTableBody();
      if (S.auth.role === 'admin') {
        renderBomEditorContainer();
        enhancePublicBomCards();
        renderAdminPanel();
      }
    }
  }

  function buildItemOptionsHtml(filterTypes = null, selected = '', stockMode = 'DUAL', sortStockFirst = false) {
    const codes = Object.keys(S.items || {}).filter(c => {
      const it = S.items[c];
      if (!it) return false;
      if (it.archived && c !== selected) return false;
      if (filterTypes && !filterTypes.includes(it.type)) return false;
      return true;
    });

    codes.sort((a, b) => {
      if (sortStockFirst && (stockMode === 'WH' || stockMode === 'FLOOR')) {
        const qa = E.roundQty((stockMode === 'WH' ? S.computed.whStock[a] : S.computed.stock[a]) || 0);
        const qb = E.roundQty((stockMode === 'WH' ? S.computed.whStock[b] : S.computed.stock[b]) || 0);
        if ((qa > 0) !== (qb > 0)) return qa > 0 ? -1 : 1;
      }
      return a.localeCompare(b);
    });

    if (codes.length === 0) return `<option value="">（尚無可選啟用料號）</option>`;
    return codes.map(c => {
      const it = S.items[c];
      const wh = E.roundQty((S.computed.whStock && S.computed.whStock[c]) || 0);
      const fl = E.roundQty((S.computed.stock && S.computed.stock[c]) || 0);
      let tag = `庫房 ${wh} / 現場 ${fl}`;
      if (stockMode === 'WH') tag = `🏬庫房 ${wh}`;
      else if (stockMode === 'FLOOR') tag = `🏭現場 ${fl}`;
      return `<option value="${E.escapeHtml(c)}" ${c === selected ? 'selected' : ''}>${E.escapeHtml(c)} — ${E.escapeHtml(it.name || '')}［${tag} ${E.escapeHtml(it.unit || '')}］</option>`;
    }).join('');
  }

  function pickSmartDefaultItem(loc, fallbackList) {
    const map = loc === 'WH' ? (S.computed.whStock || {}) : (S.computed.stock || {});
    return fallbackList.find(c => (Number(map[c]) || 0) > 0) || fallbackList[0] || '';
  }

  function renderFieldPanel(prefill = null) {
    const mount = document.getElementById('console-field-mount');
    if (!mount || !S.auth.isAuthorized) return;

    const lastWork = (() => {
      try { return JSON.parse(localStorage.getItem(LAST_WORKLOG_KEY) || 'null'); } catch { return null; }
    })();

    const modeBtns = [
      { id: 'INBOUND',  ico: '📥', label: '外部進貨' },
      { id: 'TRANSFER', ico: '🔄', label: '庫房調撥/入庫' },
      { id: 'WORKLOG',  ico: '⚙️', label: '每日報工' },
      { id: 'OUTBOUND', ico: '🚚', label: '正式出貨' },
      { id: 'ADJUST',   ico: '⚖️', label: '盤點調整' }
    ];

    const replaceBanner = CState.replacesTxId
      ? `<div class="replace-banner">
          <span>♻️ <strong>作廢重填模式</strong>：送出後新單將自動關聯原單 <code>${E.escapeHtml(CState.replacesTxId)}</code></span>
          <button type="button" class="btn btn-outline btn-sm" id="btn-cancel-replace">取消關聯</button>
        </div>`
      : '';

    const lastWorkCard = (CState.fieldType === 'WORKLOG' && lastWork && !prefill)
      ? `<div class="shortcut-card">
          <div>
            <strong>⚡ 延續上次報工：</strong>
            ${E.escapeHtml(lastWork.itemCode)} ｜ 站${lastWork.stepSeq} ${E.escapeHtml(lastWork.processName)}
            ${lastWork.lotNo ? `｜批號 <code>${E.escapeHtml(lastWork.lotNo)}</code>` : ''}
          </div>
          <button type="button" class="btn btn-primary btn-sm" id="btn-continue-last-work">一鍵帶入</button>
        </div>`
      : '';

    mount.innerHTML = `
      <div class="panel-header">
        <div>
          <h2>現場與庫房快速登錄（實名：${E.escapeHtml(S.auth.alias)}）</h2>
          <p class="muted">下拉選單皆可打字搜尋、批號自動連動型號，所有數量欄皆可直接輸入算式（如 9*10）。</p>
        </div>
      </div>
      ${replaceBanner}
      <div class="field-mode-grid">
        ${modeBtns.map(b => `
          <button type="button" class="big-mode-btn ${CState.fieldType === b.id ? 'active' : ''}" data-field-mode="${b.id}">
            <span class="ico">${b.ico}</span><span>${b.label}</span>
          </button>`).join('')}
      </div>
      ${lastWorkCard}
      <div class="card" id="field-form-card"></div>`;

    mount.querySelectorAll('[data-field-mode]').forEach(btn => {
      btn.addEventListener('click', () => { CState.fieldType = btn.dataset.fieldMode; CState.replacesTxId = null; renderFieldPanel(); });
    });
    const cancelRep = mount.querySelector('#btn-cancel-replace');
    if (cancelRep) cancelRep.addEventListener('click', () => { CState.replacesTxId = null; renderFieldPanel(); });
    const contBtn = mount.querySelector('#btn-continue-last-work');
    if (contBtn && lastWork) contBtn.addEventListener('click', () => renderFieldFormBody(lastWork));

    renderFieldFormBody(prefill);
  }

  function renderFieldFormBody(prefill = null) {
    const card = document.getElementById('field-form-card');
    if (!card) return;

    const draft = prefill || (() => {
      try {
        const saved = JSON.parse(localStorage.getItem(DRAFT_KEY) || 'null');
        return (saved && saved.fieldType === CState.fieldType) ? saved : null;
      } catch { return null; }
    })();

    const txDate = (draft && draft.txDate) || E.todayStr();
    const activeCodes = Object.keys(S.items || {}).filter(c => !S.items[c].archived).sort();

    /* -------------------- A. 外部進貨 -------------------- */
    if (CState.fieldType === 'INBOUND') {
      const itemCode = (draft && draft.itemCode) || activeCodes[0] || '';
      const loc = (draft && draft.location) || 'WH';
      card.innerHTML = `
        <h3>📥 外部進貨登錄（預設入🏬庫房帳，尚未發料至現場）</h3>
        <form id="form-inbound">
          <div class="form-row-2">
            <div>
              <label>進貨入帳位置</label>
              <select id="in-loc" class="input" required>
                <option value="WH" ${loc === 'WH' ? 'selected' : ''}>🏬 進貨至庫房帳（尚未到現場）</option>
                <option value="FLOOR" ${loc === 'FLOOR' ? 'selected' : ''}>🏭 直接進貨至現場帳</option>
              </select>
            </div>
            <div>
              <label>進貨日期</label>
              <input type="date" id="in-date" class="input" required value="${E.escapeHtml(txDate)}" />
            </div>
          </div>
          <div class="form-row">
            <label>進貨型號（可打字搜尋或點選）</label>
            <select id="in-item" class="input" required>${buildItemOptionsHtml(null, itemCode, 'DUAL')}</select>
          </div>
          <div class="form-row-2">
            <div>
              <label>進貨數量（支援算式，如 9*10）</label>
              <input type="number" id="in-qty" class="input" step="0.0001" min="0.0001" required value="${draft && draft.goodQty ? draft.goodQty : ''}" placeholder="例如 100 或 9*10" />
            </div>
            <div>
              <label>原料批號（可選此型號既有批號，或直接輸入新批號）</label>
              <div id="in-lot-slot"></div>
            </div>
          </div>
          <div class="form-row-2">
            <div>
              <label>供應商／來源（僅存私密履歷）</label>
              <input type="text" id="in-supplier" class="input" value="${E.escapeHtml((draft && draft.customerOrTarget) || '')}" placeholder="選填，公開頁不可見" />
            </div>
            <div>
              <label>備註</label>
              <input type="text" id="in-note" class="input" value="${E.escapeHtml((draft && draft.reason) || '')}" placeholder="選填" />
            </div>
          </div>
          <button type="submit" class="btn btn-success btn-lg btn-block">✅ 確認送出外部進貨</button>
        </form>`;

      const inItemSel = card.querySelector('#in-item');
      const inLocSel = card.querySelector('#in-loc');
      const inLotCombo = mountSearchCombo(card.querySelector('#in-lot-slot'), {
        inputId: 'in-lot', allowCustom: true, required: true,
        value: (draft && draft.lotNo) || '',
        placeholder: '輸入新原料批號，或點此選既有批號',
        emptyHint: '此型號尚無歷史批號，請直接輸入新原料批號'
      });

      const refreshInLots = () => inLotCombo.setOptions(getSmartLotOptions(inItemSel.value, inLocSel.value, true));
      inItemSel.addEventListener('change', refreshInLots);
      inLocSel.addEventListener('change', refreshInLots);
      refreshInLots();

      card.querySelector('#form-inbound').addEventListener('submit', handleInboundSubmit);
      attachDraftAutoSave(card, () => ({
        fieldType: 'INBOUND', location: inLocSel.value, txDate: card.querySelector('#in-date').value,
        itemCode: inItemSel.value, goodQty: card.querySelector('#in-qty').value, lotNo: inLotCombo.getValue(),
        customerOrTarget: card.querySelector('#in-supplier').value, reason: card.querySelector('#in-note').value
      }));
      scanAndEnhanceAllControls(card);
      return;
    }

    /* -------------------- B. 庫房調撥 / 現場完工入庫房 -------------------- */
    if (CState.fieldType === 'TRANSFER') {
      const initDir = (draft && draft.transferDir) || 'WH_TO_FLOOR';
      const initSrcLoc = initDir === 'WH_TO_FLOOR' ? 'WH' : 'FLOOR';
      const initItem = (draft && draft.itemCode) || pickSmartDefaultItem(initSrcLoc, activeCodes);
      const openScheds = Object.values(S.schedules || {}).filter(s => s && s.status !== 'CLOSED' && (Number(s.qty) - (Number(s.shippedQty) || 0)) > 0);

      card.innerHTML = `
        <h3>🔄 庫房調撥與現場完工入庫</h3>
        <form id="form-transfer">
          <input type="hidden" id="tr-dir" value="${E.escapeHtml(initDir)}" />
          <div class="transfer-dir-grid">
            <button type="button" class="dir-card-btn ${initDir === 'WH_TO_FLOOR' ? 'active' : ''}" data-set-dir="WH_TO_FLOOR">
              <strong>🏬 庫房發料 ➔ 🏭 現場</strong>
              <span>把進到庫房的原料／半成品撥給現場加工（扣庫房、加現場）</span>
            </button>
            <button type="button" class="dir-card-btn ${initDir === 'FLOOR_TO_WH' ? 'active' : ''}" data-set-dir="FLOOR_TO_WH">
              <strong>🏭 現場完工 ➔ 🏬 送入庫房</strong>
              <span>現場成品／半成品送進庫房存放（可綁訂單或無訂單備庫）</span>
            </button>
          </div>
          <div class="form-row-2">
            <div>
              <label>調撥日期</label>
              <input type="date" id="tr-date" class="input" required value="${E.escapeHtml(txDate)}" />
            </div>
            <div>
              <label>調撥型號（有庫存優先置頂，可打字搜尋）</label>
              <select id="tr-item" class="input" required></select>
            </div>
          </div>
          <div class="form-row-2">
            <div>
              <label>調撥批號（自動讀取符合此型號的批號，亦可手打）</label>
              <div id="tr-lot-slot"></div>
              <div id="tr-lot-hint" class="muted" style="margin-top:4px;"></div>
            </div>
            <div>
              <div class="qty-label-row">
                <label>調撥數量（支援算式）</label>
                <button type="button" id="tr-qty-fill" class="qty-fill-btn hidden">帶入該批全數</button>
              </div>
              <input type="number" id="tr-qty" class="input" step="0.0001" min="0.0001" required value="${draft && draft.goodQty ? draft.goodQty : ''}" placeholder="例如 50 或 5*10" />
            </div>
          </div>
          <div id="tr-order-block" class="${initDir === 'FLOOR_TO_WH' ? '' : 'hidden'}">
            <div class="info-callout">📦 <strong>成品／半成品入庫房歸屬（有訂單或無訂單備庫皆可）</strong></div>
            <div class="form-row-2">
              <div>
                <label>關聯訂單／出貨排程（無訂單請留空）</label>
                <select id="tr-sched" class="input">
                  <option value="">（無訂單 — 轉為庫房備庫存貨）</option>
                  ${openScheds.map(s => `<option value="${E.escapeHtml(s.schedId)}" ${draft && draft.schedId === s.schedId ? 'selected' : ''}>${E.escapeHtml(s.schedId)}｜${E.escapeHtml(s.dueDate)}｜${E.escapeHtml(s.itemCode)}（欠 ${E.roundQty(s.qty - (s.shippedQty || 0))}）</option>`).join('')}
                </select>
              </div>
              <div>
                <label>備庫／訂單標記</label>
                <input type="text" id="tr-order-tag" class="input" value="${E.escapeHtml((draft && draft.orderTag) || '無訂單備庫')}" placeholder="例如 無訂單備庫" />
              </div>
            </div>
          </div>
          <div class="form-row">
            <label>備註／交接說明</label>
            <input type="text" id="tr-note" class="input" value="${E.escapeHtml((draft && draft.reason) || '')}" placeholder="選填" />
          </div>
          <button type="submit" class="btn btn-primary btn-lg btn-block" id="btn-tr-submit">🔄 確認執行調撥入帳</button>
        </form>`;

      const dirInp = card.querySelector('#tr-dir');
      const itemSel = card.querySelector('#tr-item');
      const qtyInp = card.querySelector('#tr-qty');
      const qtyFillBtn = card.querySelector('#tr-qty-fill');
      const schedSel = card.querySelector('#tr-sched');
      const tagInp = card.querySelector('#tr-order-tag');
      let currentTrLotOpts = [];

      const updateTransferQtyFill = (lotVal) => {
        const matched = currentTrLotOpts.find(o => o.value === lotVal && o.qty > 0);
        if (matched) {
          qtyFillBtn.textContent = `⚡ 帶入全數 (${matched.qty})`;
          qtyFillBtn.dataset.fillQty = matched.qty;
          qtyFillBtn.classList.remove('hidden');
        } else {
          qtyFillBtn.classList.add('hidden');
        }
      };
      qtyFillBtn.addEventListener('click', () => { if (qtyFillBtn.dataset.fillQty) qtyInp.value = qtyFillBtn.dataset.fillQty; });

      const trLotCombo = mountSearchCombo(card.querySelector('#tr-lot-slot'), {
        inputId: 'tr-lot', allowCustom: true, required: true,
        value: (draft && draft.lotNo) || '',
        placeholder: '點此選擇符合該型號的批號，或直接輸入',
        emptyHint: '此型號在來源帳目前無餘量批號（可直接輸入批號先撥後補）',
        onChange: (val) => updateTransferQtyFill(val)
      });

      const refreshTransferUI = (resetLot = false, switchItemSmart = false) => {
        const dir = dirInp.value;
        const srcLoc = dir === 'WH_TO_FLOOR' ? 'WH' : 'FLOOR';
        const curCode = switchItemSmart ? pickSmartDefaultItem(srcLoc, activeCodes) : (itemSel.value || initItem);

        itemSel.innerHTML = buildItemOptionsHtml(null, curCode, srcLoc, true);
        if (curCode && itemSel.querySelector(`option[value="${CSS.escape(curCode)}"]`)) itemSel.value = curCode;

        card.querySelector('#tr-order-block').classList.toggle('hidden', dir !== 'FLOOR_TO_WH');
        card.querySelector('#btn-tr-submit').textContent = dir === 'WH_TO_FLOOR' ? '🏬➔🏭 確認庫房發料至現場' : '🏭➔🏬 確認現場完工送入庫房';

        currentTrLotOpts = getSmartLotOptions(itemSel.value, srcLoc, true);
        trLotCombo.setOptions(currentTrLotOpts);

        const posLots = currentTrLotOpts.filter(o => o.isPrimaryPos);
        const locName = srcLoc === 'WH' ? '庫房' : '現場';
        card.querySelector('#tr-lot-hint').innerHTML = posLots.length > 0
          ? `✅ 找到 <strong>${posLots.length}</strong> 筆符合 <strong>${E.escapeHtml(itemSel.value)}</strong> 的${locName}可用批號：${posLots.slice(0, 5).map(l => `${E.escapeHtml(l.value)}(${l.qty})`).join('、')}`
          : `${locName}目前無 <strong>${E.escapeHtml(itemSel.value)}</strong> 的餘量批號（可點框選歷史批號或直接手打先撥後補）`;

        if (resetLot || !trLotCombo.getValue()) {
          const autoVal = posLots.length > 0 ? posLots[0].value : '';
          trLotCombo.setValue(autoVal, true);
          updateTransferQtyFill(autoVal);
        } else {
          updateTransferQtyFill(trLotCombo.getValue());
        }
      };

      card.querySelectorAll('[data-set-dir]').forEach(btn => {
        btn.addEventListener('click', () => {
          card.querySelectorAll('[data-set-dir]').forEach(b => b.classList.remove('active'));
          btn.classList.add('active');
          dirInp.value = btn.dataset.setDir;
          refreshTransferUI(true, true);
        });
      });
      itemSel.addEventListener('change', () => refreshTransferUI(true, false));
      schedSel.addEventListener('change', () => {
        const sc = S.schedules[schedSel.value];
        if (sc) { itemSel.value = sc.itemCode; tagInp.value = `綁定訂單 ${sc.schedId}`; refreshTransferUI(true, false); }
        else tagInp.value = '無訂單備庫';
      });

      refreshTransferUI(false, false);
      card.querySelector('#form-transfer').addEventListener('submit', handleTransferSubmit);
      scanAndEnhanceAllControls(card);
      return;
    }

    /* -------------------- C. 正式出貨 -------------------- */
    if (CState.fieldType === 'OUTBOUND') {
      const openScheds = Object.values(S.schedules || {}).filter(s => s && s.status !== 'CLOSED' && (Number(s.qty) - (Number(s.shippedQty) || 0)) > 0);
      const schedOpts = `<option value="">（不綁定排程，直接出貨／移轉）</option>` + openScheds.map(s => {
        const rem = E.roundQty(Number(s.qty) - (Number(s.shippedQty) || 0));
        return `<option value="${E.escapeHtml(s.schedId)}" ${draft && draft.schedId === s.schedId ? 'selected' : ''}>${E.escapeHtml(s.schedId)}｜${E.escapeHtml(s.dueDate)}｜${E.escapeHtml(s.itemCode)}（欠 ${rem}）</option>`;
      }).join('');

      const initLoc = (draft && draft.location) || 'WH';
      const nonRaw = activeCodes.filter(c => S.items[c].type !== 'RAW');
      const initItem = (draft && draft.itemCode) || pickSmartDefaultItem(initLoc, nonRaw.length ? nonRaw : activeCodes);

      card.innerHTML = `
        <h3>🚚 成品／半成品正式出貨（支援庫房出貨或現場直出）</h3>
        <form id="form-outbound">
          <div class="form-row-2">
            <div>
              <label>扣帳出貨位置</label>
              <select id="out-loc" class="input" required>
                <option value="WH" ${initLoc === 'WH' ? 'selected' : ''}>🏬 從庫房帳出貨</option>
                <option value="FLOOR" ${initLoc === 'FLOOR' ? 'selected' : ''}>🏭 從現場帳直接出貨</option>
              </select>
            </div>
            <div>
              <label>出貨日期</label>
              <input type="date" id="out-date" class="input" required value="${E.escapeHtml(txDate)}" />
            </div>
          </div>
          <div class="form-row">
            <label>關聯訂單／出貨排程（選填，可打字搜尋；送出後自動累加已出貨數）</label>
            <select id="out-sched" class="input">${schedOpts}</select>
          </div>
          <div class="form-row">
            <label>出貨型號（有庫存優先置頂，可打字搜尋）</label>
            <select id="out-item" class="input" required></select>
          </div>
          <div class="form-row-2">
            <div>
              <label>出貨批號（自動讀取符合此型號的批號，亦可手打）</label>
              <div id="out-lot-slot"></div>
              <div id="out-lot-hint" class="muted" style="margin-top:4px;"></div>
            </div>
            <div>
              <div class="qty-label-row">
                <label>出貨數量（支援算式）</label>
                <button type="button" id="out-qty-fill" class="qty-fill-btn hidden">帶入該批全數</button>
              </div>
              <input type="number" id="out-qty" class="input" step="0.0001" min="0.0001" required value="${draft && draft.goodQty ? draft.goodQty : ''}" placeholder="例如 20 或 4*5" />
            </div>
          </div>
          <div class="form-row-2">
            <div>
              <label>下一端／客戶對象（僅存私密履歷）</label>
              <input type="text" id="out-target" class="input" value="${E.escapeHtml((draft && draft.customerOrTarget) || '')}" placeholder="例如 客戶 / 下一站" />
            </div>
            <div>
              <label>備註</label>
              <input type="text" id="out-note" class="input" value="${E.escapeHtml((draft && draft.reason) || '')}" placeholder="選填" />
            </div>
          </div>
          <button type="submit" class="btn btn-primary btn-lg btn-block">🚚 確認送出出貨紀錄</button>
        </form>`;

      const locSel = card.querySelector('#out-loc');
      const itemSel = card.querySelector('#out-item');
      const schedSel = card.querySelector('#out-sched');
      const qtyInp = card.querySelector('#out-qty');
      const qtyFillBtn = card.querySelector('#out-qty-fill');
      let currentOutLotOpts = [];

      const updateOutQtyFill = (lotVal) => {
        const matched = currentOutLotOpts.find(o => o.value === lotVal && o.qty > 0);
        if (matched) {
          qtyFillBtn.textContent = `⚡ 帶入該批餘量 (${matched.qty})`;
          qtyFillBtn.dataset.fillQty = matched.qty;
          qtyFillBtn.classList.remove('hidden');
        } else {
          qtyFillBtn.classList.add('hidden');
        }
      };
      qtyFillBtn.addEventListener('click', () => { if (qtyFillBtn.dataset.fillQty) qtyInp.value = qtyFillBtn.dataset.fillQty; });

      const outLotCombo = mountSearchCombo(card.querySelector('#out-lot-slot'), {
        inputId: 'out-lot', allowCustom: true, required: true,
        value: (draft && draft.lotNo) || '',
        placeholder: '點此選擇符合該型號的出貨批號，或手動輸入',
        emptyHint: '此型號目前無餘量批號（可直接輸入批號先出後補）',
        onChange: (val) => updateOutQtyFill(val)
      });

      const refreshOutLots = (resetLot = false) => {
        const loc = locSel.value;
        const curCode = itemSel.value || initItem;
        itemSel.innerHTML = buildItemOptionsHtml(null, curCode, loc, true);
        if (curCode && itemSel.querySelector(`option[value="${CSS.escape(curCode)}"]`)) itemSel.value = curCode;

        currentOutLotOpts = getSmartLotOptions(itemSel.value, loc, true);
        outLotCombo.setOptions(currentOutLotOpts);

        const posLots = currentOutLotOpts.filter(o => o.isPrimaryPos);
        const locName = loc === 'WH' ? '庫房' : '現場';
        card.querySelector('#out-lot-hint').innerHTML = posLots.length > 0
          ? `✅ 找到 <strong>${posLots.length}</strong> 筆符合 <strong>${E.escapeHtml(itemSel.value)}</strong> 的${locName}可出批號`
          : `${locName}目前無 <strong>${E.escapeHtml(itemSel.value)}</strong> 的餘量批號（允許先出後補帳）`;

        if (resetLot || !outLotCombo.getValue()) {
          const autoVal = posLots.length > 0 ? posLots[0].value : '';
          outLotCombo.setValue(autoVal, true);
          updateOutQtyFill(autoVal);
        } else {
          updateOutQtyFill(outLotCombo.getValue());
        }
      };

      locSel.addEventListener('change', () => refreshOutLots(true));
      itemSel.addEventListener('change', () => refreshOutLots(true));
      schedSel.addEventListener('change', () => {
        const sc = S.schedules[schedSel.value];
        if (sc) { itemSel.value = sc.itemCode; qtyInp.value = E.roundQty(Math.max(0, Number(sc.qty) - (Number(sc.shippedQty) || 0))); refreshOutLots(true); }
      });
      refreshOutLots(false);
      card.querySelector('#form-outbound').addEventListener('submit', handleOutboundSubmit);
      scanAndEnhanceAllControls(card);
      return;
    }

    /* -------------------- D. 盤點差異調整 -------------------- */
    if (CState.fieldType === 'ADJUST') {
      const initLoc = (draft && draft.location) || 'FLOOR';
      const initItem = (draft && draft.itemCode) || activeCodes[0] || '';
      const defaultAdjLot = 'ADJ-' + E.todayStr().replace(/-/g, '').slice(2);

      card.innerHTML = `
        <h3>⚖️ 盤點差異調整單（打錯可於流水帳一鍵沖銷取消）</h3>
        <form id="form-adjust">
          <div class="form-row-2">
            <div>
              <label>調整帳別</label>
              <select id="adj-loc" class="input" required>
                <option value="FLOOR" ${initLoc === 'FLOOR' ? 'selected' : ''}>🏭 調整現場帳</option>
                <option value="WH" ${initLoc === 'WH' ? 'selected' : ''}>🏬 調整庫房帳</option>
              </select>
            </div>
            <div>
              <label>調整日期</label>
              <input type="date" id="adj-date" class="input" required value="${E.escapeHtml(txDate)}" />
            </div>
          </div>
          <div class="form-row">
            <label>料號（可打字搜尋或點選）</label>
            <select id="adj-item" class="input" required>${buildItemOptionsHtml(null, initItem, 'DUAL')}</select>
          </div>
          <div class="form-row-2">
            <div>
              <label>增減數量（盤盈填正數，盤虧填負數；支援算式）</label>
              <input type="number" id="adj-qty" class="input" step="0.0001" required value="${draft && draft.goodQty ? draft.goodQty : ''}" placeholder="例如 +5 或 -2" />
            </div>
            <div>
              <label>對應批號（可選此料號既有批號，或直接輸入）</label>
              <div id="adj-lot-slot"></div>
            </div>
          </div>
          <div class="form-row">
            <label>調整原因（必填，寫入 Audit Log）</label>
            <input type="text" id="adj-reason" class="input" required value="${E.escapeHtml((draft && draft.reason) || '')}" placeholder="例如 月底盤點盤盈 / 品管破壞性抽檢 2 顆" />
          </div>
          <button type="submit" class="btn btn-warning btn-lg btn-block">⚖️ 確認寫入盤點調整單</button>
        </form>`;

      const adjLocSel = card.querySelector('#adj-loc');
      const adjItemSel = card.querySelector('#adj-item');
      const adjLotCombo = mountSearchCombo(card.querySelector('#adj-lot-slot'), {
        inputId: 'adj-lot', allowCustom: true, required: true,
        value: (draft && draft.lotNo) || defaultAdjLot,
        placeholder: '點此選擇該料號既有批號，或直接輸入盤點批號'
      });

      const refreshAdjLots = () => {
        const opts = getSmartLotOptions(adjItemSel.value, adjLocSel.value, true);
        opts.push({ value: defaultAdjLot, label: defaultAdjLot, display: defaultAdjLot, badge: '今日預設盤點批號', badgeCls: 'badge-semi', searchText: `${defaultAdjLot} 盤點` });
        adjLotCombo.setOptions(opts);
      };
      adjLocSel.addEventListener('change', refreshAdjLots);
      adjItemSel.addEventListener('change', refreshAdjLots);
      refreshAdjLots();

      card.querySelector('#form-adjust').addEventListener('submit', handleAdjustSubmit);
      scanAndEnhanceAllControls(card);
      return;
    }

    /* -------------------- E. 每日製程報工 -------------------- */
    const bomCodes = Object.keys(S.boms || {}).filter(c => S.items[c] && (!S.items[c].archived || (draft && draft.itemCode === c))).sort();
    if (bomCodes.length === 0) {
      card.innerHTML = `<div class="empty-state">尚未建立任何製程 BOM 配方。請由管理員至「🧩 製程 BOM」建立配方後再進行報工。</div>`;
      return;
    }

    const initItem = (draft && draft.itemCode && S.boms[draft.itemCode]) ? draft.itemCode : bomCodes[0];
    const openScheds = Object.values(S.schedules || {}).filter(s => s && s.status !== 'CLOSED' && (Number(s.qty) - (Number(s.shippedQty) || 0)) > 0);

    card.innerHTML = `
      <h3>⚙️ 每日製程報工單（支援前站多批號 WIP 併批、混批組裝與完工直入庫房）</h3>
      <form id="form-worklog">
        <div class="form-row-2">
          <div>
            <label>報工日期</label>
            <input type="date" id="wk-date" class="input" required value="${E.escapeHtml(txDate)}" />
          </div>
          <div>
            <label>生產型號（已建 BOM，可打字搜尋）</label>
            <select id="wk-item" class="input" required>
              ${bomCodes.map(c => `<option value="${E.escapeHtml(c)}" ${c === initItem ? 'selected' : ''}>${E.escapeHtml(c)} — ${E.escapeHtml((S.items[c] && S.items[c].name) || '')}</option>`).join('')}
            </select>
          </div>
        </div>
        <div class="form-row">
          <label>執行製程站別（可打字搜尋）</label>
          <select id="wk-step" class="input" required></select>
          <div id="wk-step-info" class="muted" style="margin-top:6px;"></div>
        </div>
        <label class="rework-toggle-box">
          <input type="checkbox" id="wk-is-rework" ${draft && draft.isRework ? 'checked' : ''} />
          <div>
            <strong>🔁 此筆為「重工報工（Rework）」</strong>
            <div class="muted" style="margin:0;">勾選後只消耗本站待重工池批號，<strong>絕不二次扣減現場原料或上一站 WIP</strong>。</div>
          </div>
        </label>
        <div class="form-row-2" style="grid-template-columns: repeat(3, 1fr);">
          <div>
            <label>良品數（支援算式）</label>
            <input type="number" id="wk-good" class="input" step="0.0001" min="0" required value="${draft && draft.goodQty != null ? draft.goodQty : 10}" />
          </div>
          <div>
            <label>報廢不良數</label>
            <input type="number" id="wk-scrap" class="input" step="0.0001" min="0" value="${draft && draft.scrapQty != null ? draft.scrapQty : 0}" />
          </div>
          <div>
            <label>待重工數</label>
            <input type="number" id="wk-rework" class="input" step="0.0001" min="0" value="${draft && draft.reworkQty != null ? draft.reworkQty : 0}" />
          </div>
        </div>
        <div id="wk-prev-wip-box"></div>
        <div id="wk-materials-box"></div>
        <div id="wk-final-dest-box" class="hidden" style="margin-bottom:12px;">
          <div class="info-callout" style="margin-bottom:8px;">🏁 <strong>此為最終完工站</strong>：可選擇良品暫放現場，或直接送進庫房帳。</div>
          <div class="form-row-2">
            <div>
              <label>完工良品入帳位置</label>
              <select id="wk-dest-loc" class="input">
                <option value="FLOOR" ${(!draft || draft.location !== 'WH') ? 'selected' : ''}>🏭 暫放現場帳（後續再調撥或出貨）</option>
                <option value="WH" ${(draft && draft.location === 'WH') ? 'selected' : ''}>🏬 完工直接送入庫房帳</option>
              </select>
            </div>
            <div id="wk-wh-order-col" class="${(draft && draft.location === 'WH') ? '' : 'hidden'}">
              <label>庫房歸屬（綁定訂單或無訂單備庫）</label>
              <select id="wk-wh-sched" class="input">
                <option value="">（無訂單備庫）</option>
                ${openScheds.map(s => `<option value="${E.escapeHtml(s.schedId)}" ${draft && draft.schedId === s.schedId ? 'selected' : ''}>${E.escapeHtml(s.schedId)}｜${E.escapeHtml(s.itemCode)} (${E.escapeHtml(s.dueDate)})</option>`).join('')}
              </select>
            </div>
          </div>
        </div>
        <div class="form-row-2">
          <div>
            <label>產出／合併生產批號 <span id="wk-merge-badge"></span></label>
            <input type="text" id="wk-lot" class="input" required value="${E.escapeHtml((draft && draft.lotNo) || '')}" placeholder="自動沿用或產生新合併批號" />
          </div>
          <div>
            <label>今日作業備註</label>
            <input type="text" id="wk-note" class="input" value="${E.escapeHtml((draft && draft.reason) || '')}" placeholder="例如 機台 #2 研磨完成" />
          </div>
        </div>
        <button type="submit" class="btn btn-primary btn-lg btn-block">⚡ 確認送出每日報工</button>
      </form>`;

    const itemSel = card.querySelector('#wk-item');
    const stepSel = card.querySelector('#wk-step');
    const reworkChk = card.querySelector('#wk-is-rework');
    const goodInp = card.querySelector('#wk-good');
    const scrapInp = card.querySelector('#wk-scrap');
    const reworkInp = card.querySelector('#wk-rework');
    const lotInp = card.querySelector('#wk-lot');
    const destLocSel = card.querySelector('#wk-dest-loc');

    const getCurrentStepCtx = () => {
      const outCode = itemSel.value;
      const bom = S.boms[outCode];
      const steps = (bom && Array.isArray(bom.steps) ? bom.steps : []).slice().sort((a, b) => (a.seq || 0) - (b.seq || 0));
      const idx = steps.findIndex(st => String(st.seq) === String(stepSel.value));
      const st = steps[idx >= 0 ? idx : 0];
      return { outCode, bom, steps, st, prevSt: idx > 0 ? steps[idx - 1] : null, isFinal: idx === steps.length - 1 };
    };

    const recalcSuggestedOutputLot = (forceReset = false) => {
      const { outCode, st } = getCurrentStepCtx();
      if (!st) return;

      const uniqueSourceLots = new Set();
      card.querySelectorAll('#wk-prev-wip-box .split-lot, #wk-materials-box .split-lot').forEach(inp => {
        const v = inp.value.trim();
        const row = inp.closest('.lot-split-row');
        const q = row ? parseNumOrExpr(row.querySelector('.split-qty').value, 0) : 0;
        if (v && q > 0 && v !== 'UNASSIGNED-NEG' && v !== 'UNASSIGNED') uniqueSourceLots.add(v);
      });

      const badgeEl = card.querySelector('#wk-merge-badge');
      if (badgeEl) {
        badgeEl.innerHTML = uniqueSourceLots.size > 1
          ? `<span class="badge badge-semi">多批併批合併</span>`
          : (st.inheritLot && uniqueSourceLots.size === 1 ? `<span class="badge badge-blue">沿用來源批號</span>` : '');
      }
      if (!forceReset && lotInp.value && !lotInp.dataset.autoSet) return;

      if (st.inheritLot && uniqueSourceLots.size === 1) {
        lotInp.value = Array.from(uniqueSourceLots)[0];
        lotInp.dataset.autoSet = '1';
      } else {
        lotInp.value = `WO-${E.todayStr().replace(/-/g, '').slice(2)}-${outCode}-${String(Date.now()).slice(-3)}`;
        lotInp.dataset.autoSet = '1';
      }
    };
    lotInp.addEventListener('input', () => { delete lotInp.dataset.autoSet; });

    const appendSplitLotRow = (boxEl, lotOpts, initialLot, initialQty, placeholderText) => {
      const row = document.createElement('div');
      row.className = 'lot-split-row';
      row.innerHTML = `
        <div class="split-lot-slot"></div>
        <input type="number" class="input split-qty" step="0.0001" min="0" value="${initialQty}" required />
        <button type="button" class="btn btn-outline btn-sm btn-rm-split">✕</button>`;

      mountSearchCombo(row.querySelector('.split-lot-slot'), {
        options: lotOpts, value: initialLot, allowCustom: true, required: true,
        inputClass: 'split-lot', placeholder: placeholderText,
        onChange: () => recalcSuggestedOutputLot(true)
      });
      const qtyEl = row.querySelector('.split-qty');
      enhanceNumberInput(qtyEl);
      qtyEl.addEventListener('input', () => recalcSuggestedOutputLot(true));
      row.querySelector('.btn-rm-split').addEventListener('click', () => {
        if (boxEl.querySelectorAll('.lot-split-row').length > 1) { row.remove(); recalcSuggestedOutputLot(true); }
      });
      boxEl.appendChild(row);
    };

    const populateSteps = (targetSeq = null) => {
      const bom = S.boms[itemSel.value];
      const steps = (bom && Array.isArray(bom.steps) ? bom.steps : []).slice().sort((a, b) => (a.seq || 0) - (b.seq || 0));
      stepSel.innerHTML = steps.map((st, idx) => {
        const tag = idx === steps.length - 1 ? '（最終完工站）' : '（轉入站間 WIP）';
        const outTag = st.isOutsourced ? '［委外］' : '';
        return `<option value="${st.seq}" ${String(st.seq) === String(targetSeq) ? 'selected' : ''}>站 ${st.seq}：${E.escapeHtml(st.processName)}${outTag} ${tag}</option>`;
      }).join('');
      refreshWorklogStepDetail(true);
    };

    const refreshWorklogStepDetail = (autoResetLot = false, presetConsumed = null, presetWipLots = null) => {
      const { outCode, st, prevSt, isFinal } = getCurrentStepCtx();
      if (!st) return;

      const isRework = reworkChk.checked;
      reworkInp.disabled = isRework;
      if (isRework) reworkInp.value = 0;
      card.querySelector('#wk-final-dest-box').classList.toggle('hidden', !isFinal);

      const prevWipTotal = prevSt ? E.roundQty(S.computed.wip[`${outCode}::站${prevSt.seq}`] || 0) : null;
      const reworkPoolTotal = E.roundQty(S.computed.wip[`${outCode}::站${st.seq}(待重工)`] || 0);
      card.querySelector('#wk-step-info').innerHTML = [
        prevSt ? `前站（站${prevSt.seq} ${prevSt.processName}）總 WIP：<strong>${prevWipTotal}</strong>` : '此站為首站（消耗🏭現場帳原料／半成品）',
        `本站待重工池：<strong>${reworkPoolTotal}</strong>`,
        isFinal ? '最終站良品可選入現場或庫房' : `良品將轉入 <strong>${outCode}::站${st.seq} WIP</strong>`
      ].join(' ｜ ');

      const goodVal = Math.max(0, parseNumOrExpr(goodInp.value, 0));
      const scrapVal = Math.max(0, parseNumOrExpr(scrapInp.value, 0));
      const reworkVal = isRework ? 0 : Math.max(0, parseNumOrExpr(reworkInp.value, 0));
      const totalProcessed = E.roundQty(goodVal + scrapVal + reworkVal);

      const wipBox = card.querySelector('#wk-prev-wip-box');
      if (!isRework && !prevSt) {
        wipBox.innerHTML = '';
      } else {
        const targetSeq = isRework ? st.seq : prevSt.seq;
        const targetQty = isRework ? E.roundQty(goodVal + scrapVal) : totalProcessed;
        const wipLotsAvail = E.getBomStepWipLots(outCode, targetSeq, isRework);
        const wipComboOpts = wipLotsAvail.map(w => ({
          value: w.lotNo, label: w.lotNo, display: w.lotNo, qty: w.qty,
          badge: `站${targetSeq} 餘 ${w.qty}`, badgeCls: w.qty > 0 ? 'badge-green' : 'badge-red',
          searchText: `${w.lotNo} ${w.qty}`.toLowerCase()
        }));
        const poolTitle = isRework
          ? `🔁 消耗本站（站${st.seq}）待重工池批號（共需消化 ${targetQty}）`
          : `⚙️ 消耗前站（站${prevSt.seq} ${prevSt.processName}）WIP 批號（共需 ${targetQty}；支援多批併批）`;

        const allocs = (presetWipLots && presetWipLots.length > 0)
          ? presetWipLots.map(w => ({ lotNo: w.lotNo, qty: w.qty }))
          : (targetQty > 0 ? autoAllocateFifoFromList(wipLotsAvail, targetQty) : [{ lotNo: (wipLotsAvail[0] && wipLotsAvail[0].lotNo) || '', qty: 0 }]);

        const totalAvail = wipLotsAvail.reduce((a, b) => a + Math.max(0, b.qty), 0);
        const warn = totalAvail < targetQty
          ? `<span class="badge badge-red">可用批號總餘量 ${E.roundQty(totalAvail)}（將產生負 WIP）</span>`
          : `<span class="badge badge-green">現存 ${wipLotsAvail.length} 批（共 ${E.roundQty(totalAvail)}）</span>`;

        wipBox.innerHTML = `
          <div class="mat-alloc-card wip-card">
            <div class="mat-alloc-head">
              <div><strong>${poolTitle}</strong> ${warn}</div>
              <button type="button" class="btn btn-outline btn-sm" id="btn-add-wip-split">＋ 同站併批拆分</button>
            </div>
            <div class="split-rows" id="wk-wip-split-rows"></div>
          </div>`;

        const wipRowsEl = wipBox.querySelector('#wk-wip-split-rows');
        allocs.forEach(a => appendSplitLotRow(wipRowsEl, wipComboOpts, a.lotNo, a.qty, '點此選前站 WIP 批號或手打'));
        wipBox.querySelector('#btn-add-wip-split').addEventListener('click', () => appendSplitLotRow(wipRowsEl, wipComboOpts, '', 0, '點此選另一批前站 WIP 批號'));
      }

      const matBox = card.querySelector('#wk-materials-box');
      if (isRework || !Array.isArray(st.inputs) || st.inputs.length === 0) {
        matBox.innerHTML = isRework ? '' : `<div class="muted" style="margin-bottom:10px;">➡️ 本站無新增投入料件，純消耗上方前站 WIP 批號。</div>`;
      } else {
        matBox.innerHTML = `<div style="margin-bottom:12px;">
          <label style="display:block; font-size:0.84rem; font-weight:700; margin-bottom:6px;">
            📦 本站投入料批號分配（扣🏭現場帳｜總處理數 ${totalProcessed}；自動讀取各材料相符批號）
          </label>
          <div id="wk-mat-cards-wrap"></div>
        </div>`;

        const wrapEl = matBox.querySelector('#wk-mat-cards-wrap');
        st.inputs.forEach(inp => {
          const needQty = E.roundQty(totalProcessed * (Number(inp.qtyPerUnit) || 0));
          const availFloor = E.roundQty(S.computed.stock[inp.itemCode] || 0);
          const availWh = E.roundQty((S.computed.whStock && S.computed.whStock[inp.itemCode]) || 0);
          const warn = availFloor < needQty
            ? `<span class="badge badge-red">現場僅 ${availFloor}（庫房尚有 ${availWh}，建議先庫房發料）</span>`
            : `<span class="badge badge-green">現場現存 ${availFloor}</span>`;

          const floorLotsRaw = getAvailableLotsForItem(inp.itemCode, 'FLOOR');
          const smartMatLotOpts = getSmartLotOptions(inp.itemCode, 'FLOOR', true);

          let allocs = (presetConsumed && Array.isArray(presetConsumed))
            ? presetConsumed.filter(c => c.itemCode === inp.itemCode).map(c => ({ lotNo: c.lotNo, qty: c.qty }))
            : [];
          if (allocs.length === 0) {
            allocs = needQty > 0 ? autoAllocateFifoFromList(floorLotsRaw, needQty) : [{ lotNo: (floorLotsRaw[0] && floorLotsRaw[0].lotNo) || '', qty: 0 }];
          }

          const mc = document.createElement('div');
          mc.className = 'mat-alloc-card';
          mc.dataset.matCode = inp.itemCode;
          mc.dataset.matNeed = needQty;
          mc.innerHTML = `
            <div class="mat-alloc-head">
              <div><strong>${E.escapeHtml(inp.itemCode)}</strong>（× ${inp.qtyPerUnit}，共需 <strong>${needQty}</strong>） ${warn}</div>
              <button type="button" class="btn btn-outline btn-sm btn-add-mat-split">＋ 混批拆分</button>
            </div>
            <div class="split-rows"></div>`;

          const rowsEl = mc.querySelector('.split-rows');
          allocs.forEach(a => appendSplitLotRow(rowsEl, smartMatLotOpts, a.lotNo, a.qty, `點此選 ${inp.itemCode} 批號或手打`));
          mc.querySelector('.btn-add-mat-split').addEventListener('click', () => appendSplitLotRow(rowsEl, smartMatLotOpts, '', 0, `點此選 ${inp.itemCode} 另一批號`));
          wrapEl.appendChild(mc);
        });
      }

      recalcSuggestedOutputLot(autoResetLot);
    };

    destLocSel.addEventListener('change', () => card.querySelector('#wk-wh-order-col').classList.toggle('hidden', destLocSel.value !== 'WH'));
    itemSel.addEventListener('change', () => populateSteps());
    stepSel.addEventListener('change', () => refreshWorklogStepDetail(true));
    reworkChk.addEventListener('change', () => refreshWorklogStepDetail(true));
    [goodInp, scrapInp, reworkInp].forEach(el => el.addEventListener('input', () => {
      if (el.value.trim() !== '' && evalMathExpr(el.value) === null) return;
      refreshWorklogStepDetail(false);
    }));

    populateSteps(draft && draft.stepSeq);
    if (draft && (draft.consumedLots || draft.consumedWipLots)) {
      refreshWorklogStepDetail(false, draft.consumedLots, draft.consumedWipLots);
      if (draft.lotNo) { lotInp.value = draft.lotNo; delete lotInp.dataset.autoSet; }
    }

    card.querySelector('#form-worklog').addEventListener('submit', e => handleWorklogSubmit(e, getCurrentStepCtx));
    attachDraftAutoSave(card, () => ({
      fieldType: 'WORKLOG', txDate: card.querySelector('#wk-date').value, itemCode: itemSel.value,
      stepSeq: Number(stepSel.value), isRework: reworkChk.checked,
      goodQty: parseNumOrExpr(goodInp.value, 0), scrapQty: parseNumOrExpr(scrapInp.value, 0), reworkQty: parseNumOrExpr(reworkInp.value, 0),
      location: destLocSel.value, lotNo: lotInp.value, reason: card.querySelector('#wk-note').value
    }));
    scanAndEnhanceAllControls(card);
  }

  function attachDraftAutoSave(container, getter) {
    container.addEventListener('input', () => { try { localStorage.setItem(DRAFT_KEY, JSON.stringify(getter())); } catch {} });
  }

  /* ==================== 現場送單處理 ==================== */
  async function submitStandardTx(tx, { customerOrTarget = '', reason = '', extraUpdates = {} }) {
    const ts = serverNow();
    const logId = genId('LOG');
    const queueId = genId('Q');

    tx.createdAt = ts;
    tx.operatorAlias = S.auth.alias;
    if (CState.replacesTxId) tx.replacesTxId = CState.replacesTxId;

    const auditRec = {
      logId, action: 'TX_CREATE', refTxId: tx.txId,
      operatorEmail: S.auth.email, operatorAlias: S.auth.alias,
      customerOrTarget: customerOrTarget || '', reason: reason || '', serverTime: ts
    };
    const updates = Object.assign({}, extraUpdates, {
      [`public_view/transactions/${tx.txId}`]: tx,
      [`private_console/audit_logs/${logId}`]: auditRec,
      [`private_console/sync_queue/${queueId}`]: { ...auditRec, tx },
      'private_console/sync_flags/mirrorDirty': true
    });

    await commitMultiPath(updates);
    localStorage.removeItem(DRAFT_KEY);
    CState.replacesTxId = null;
  }

  async function handleInboundSubmit(e) {
    e.preventDefault();
    const loc = document.getElementById('in-loc').value;
    const tx = {
      txId: genId('IN'), txType: 'INBOUND', location: loc, status: 'ACTIVE',
      txDate: document.getElementById('in-date').value, itemCode: document.getElementById('in-item').value,
      goodQty: E.roundQty(parseNumOrExpr(document.getElementById('in-qty').value, 0)), scrapQty: 0, reworkQty: 0,
      lotNo: document.getElementById('in-lot').value.trim(), consumedLots: []
    };
    if (!tx.itemCode || tx.goodQty <= 0 || !tx.lotNo) return E.showToast('請填寫型號、正數進貨量與原料批號', 'error');
    try {
      await submitStandardTx(tx, { customerOrTarget: document.getElementById('in-supplier').value.trim(), reason: document.getElementById('in-note').value.trim() });
      E.showToast(`進貨單 ${tx.txId} 已入${loc === 'WH' ? '🏬庫房帳' : '🏭現場帳'}！`, 'success');
      renderFieldPanel();
    } catch (err) { E.showToast('寫入失敗：' + err.message, 'error'); }
  }

  async function handleTransferSubmit(e) {
    e.preventDefault();
    const dir = document.getElementById('tr-dir').value;
    const schedId = dir === 'FLOOR_TO_WH' ? document.getElementById('tr-sched').value : '';
    const orderTag = dir === 'FLOOR_TO_WH' ? (schedId ? `綁定訂單 ${schedId}` : (document.getElementById('tr-order-tag').value.trim() || '無訂單備庫')) : '';
    const tx = {
      txId: genId('TR'), txType: 'TRANSFER', transferDir: dir, location: dir === 'WH_TO_FLOOR' ? 'FLOOR' : 'WH',
      status: 'ACTIVE', txDate: document.getElementById('tr-date').value, itemCode: document.getElementById('tr-item').value,
      goodQty: E.roundQty(parseNumOrExpr(document.getElementById('tr-qty').value, 0)), scrapQty: 0, reworkQty: 0,
      lotNo: document.getElementById('tr-lot').value.trim(), schedId, orderTag, consumedLots: []
    };
    if (!tx.itemCode || tx.goodQty <= 0 || !tx.lotNo) return E.showToast('請填寫調撥型號、批號與大於 0 的數量', 'error');
    try {
      await submitStandardTx(tx, { customerOrTarget: dir === 'WH_TO_FLOOR' ? '現場產線' : `庫房(${orderTag})`, reason: document.getElementById('tr-note').value.trim() || orderTag });
      E.showToast(dir === 'WH_TO_FLOOR' ? `庫房發料 ${tx.txId} 已撥入現場！` : `現場入庫 ${tx.txId} 已送進庫房（${orderTag}）！`, 'success');
      renderFieldPanel();
    } catch (err) { E.showToast('調撥失敗：' + err.message, 'error'); }
  }

  async function handleOutboundSubmit(e) {
    e.preventDefault();
    const loc = document.getElementById('out-loc').value;
    const schedId = document.getElementById('out-sched').value;
    const tx = {
      txId: genId('OUT'), txType: 'OUTBOUND', location: loc, status: 'ACTIVE',
      txDate: document.getElementById('out-date').value, itemCode: document.getElementById('out-item').value,
      goodQty: E.roundQty(parseNumOrExpr(document.getElementById('out-qty').value, 0)), scrapQty: 0, reworkQty: 0,
      lotNo: document.getElementById('out-lot').value.trim(), schedId: schedId || '', consumedLots: []
    };
    if (!tx.itemCode || tx.goodQty <= 0 || !tx.lotNo) return E.showToast('請填寫出貨型號、數量與批號', 'error');

    const extraUpdates = {};
    if (schedId && S.schedules[schedId]) {
      const sc = S.schedules[schedId];
      const newShipped = E.roundQty((Number(sc.shippedQty) || 0) + tx.goodQty);
      extraUpdates[`public_view/schedules/${schedId}/shippedQty`] = newShipped;
      if (newShipped >= Number(sc.qty)) extraUpdates[`public_view/schedules/${schedId}/status`] = 'CLOSED';
    }
    try {
      await submitStandardTx(tx, { customerOrTarget: document.getElementById('out-target').value.trim(), reason: document.getElementById('out-note').value.trim(), extraUpdates });
      E.showToast(`出貨單 ${tx.txId} 已從${loc === 'WH' ? '🏬庫房' : '🏭現場'}扣帳！`, 'success');
      renderFieldPanel();
    } catch (err) { E.showToast('出貨失敗：' + err.message, 'error'); }
  }

  async function handleAdjustSubmit(e) {
    e.preventDefault();
    const loc = document.getElementById('adj-loc').value;
    const qty = E.roundQty(parseNumOrExpr(document.getElementById('adj-qty').value, 0));
    const reason = document.getElementById('adj-reason').value.trim();
    if (!qty || !reason) return E.showToast('調整數量不可為 0 且必須填寫原因', 'error');

    const tx = {
      txId: genId('ADJ'), txType: 'ADJUST', location: loc, status: 'ACTIVE',
      txDate: document.getElementById('adj-date').value, itemCode: document.getElementById('adj-item').value,
      goodQty: qty, scrapQty: 0, reworkQty: 0, lotNo: document.getElementById('adj-lot').value.trim(), consumedLots: []
    };
    try {
      await submitStandardTx(tx, { reason });
      E.showToast(`盤點調整單 ${tx.txId} 已寫入${loc === 'WH' ? '🏬庫房帳' : '🏭現場帳'}！`, 'success');
      renderFieldPanel();
    } catch (err) { E.showToast('寫入失敗：' + err.message, 'error'); }
  }

  async function handleWorklogSubmit(e, getCurrentStepCtx) {
    e.preventDefault();
    const { outCode, bom, st, prevSt, isFinal } = getCurrentStepCtx();
    if (!st) return E.showToast('找不到選取的製程站別', 'error');

    const isRework = document.getElementById('wk-is-rework').checked;
    const goodQty = E.roundQty(parseNumOrExpr(document.getElementById('wk-good').value, 0));
    const scrapQty = E.roundQty(parseNumOrExpr(document.getElementById('wk-scrap').value, 0));
    const reworkQty = isRework ? 0 : E.roundQty(parseNumOrExpr(document.getElementById('wk-rework').value, 0));
    const lotNo = document.getElementById('wk-lot').value.trim();

    if (goodQty + scrapQty + reworkQty <= 0) return E.showToast('良品、報廢或待重工數至少需有一項大於 0', 'error');
    if (!lotNo) return E.showToast('請填寫生產／產出批號', 'error');

    const consumedWipLots = [];
    document.querySelectorAll('#wk-prev-wip-box .lot-split-row').forEach(r => {
      const lNo = r.querySelector('.split-lot').value.trim();
      const q = E.roundQty(parseNumOrExpr(r.querySelector('.split-qty').value, 0));
      if (q > 0 && lNo) consumedWipLots.push({ lotNo: lNo, qty: q });
    });

    const consumedLots = [];
    if (!isRework) {
      for (const mc of document.querySelectorAll('#wk-materials-box .mat-alloc-card')) {
        const mCode = mc.dataset.matCode;
        for (const r of mc.querySelectorAll('.lot-split-row')) {
          const lNo = r.querySelector('.split-lot').value.trim();
          const q = E.roundQty(parseNumOrExpr(r.querySelector('.split-qty').value, 0));
          if (q > 0) {
            if (!lNo) return E.showToast(`請填寫材料 ${mCode} 的消耗批號`, 'error');
            consumedLots.push({ itemCode: mCode, lotNo: lNo, qty: q });
          }
        }
      }
    }

    const destLoc = isFinal ? document.getElementById('wk-dest-loc').value : 'FLOOR';
    const whSchedId = (isFinal && destLoc === 'WH') ? document.getElementById('wk-wh-sched').value : '';
    const orderTag = (isFinal && destLoc === 'WH') ? (whSchedId ? `綁定訂單 ${whSchedId}` : '無訂單備庫') : '';

    const tx = {
      txId: genId('WK'), txType: 'WORKLOG', location: destLoc, status: 'ACTIVE',
      txDate: document.getElementById('wk-date').value, itemCode: outCode,
      stepSeq: Number(st.seq), prevStepSeq: prevSt ? Number(prevSt.seq) : null,
      processName: st.processName, isFinalStep: isFinal, isRework,
      goodQty, scrapQty, reworkQty, lotNo, schedId: whSchedId, orderTag,
      consumedLots, consumedWipLots, bomVersion: (bom && bom.version) || 1
    };

    try {
      await submitStandardTx(tx, {
        customerOrTarget: (isFinal && destLoc === 'WH') ? `完工直入庫房(${orderTag})` : '',
        reason: document.getElementById('wk-note').value.trim()
      });
      localStorage.setItem(LAST_WORKLOG_KEY, JSON.stringify({ itemCode: outCode, stepSeq: st.seq, processName: st.processName, lotNo }));
      E.showToast(`報工單 ${tx.txId} 已完成扣料與入帳！`, 'success');
      renderFieldPanel();
    } catch (err) { E.showToast('報工寫入失敗：' + err.message, 'error'); }
  }

  /* ==================== 4. 流水帳、管理員改日期與沖銷作廢 ==================== */
  function renderLedgerPanel() {
    const mount = document.getElementById('console-ledger-mount');
    if (!mount || !S.auth.isAuthorized) return;

    const chips = [
      { id: 'ALL', label: '全部紀錄' }, { id: 'ACTIVE', label: '有效單據' },
      { id: 'SCRAP', label: '⚠️ 含報廢單' }, { id: 'ADJUST', label: '⚖️ 盤點調整單' },
      { id: 'TRANSFER', label: '🔄 庫房調撥' }, { id: 'VOIDED', label: '已作廢' },
      { id: 'REVERSAL', label: '負數沖銷單' }
    ];

    mount.innerHTML = `
      <div class="panel-header">
        <div>
          <h2>不可變交易流水帳與作廢沖銷</h2>
          <p class="muted">管理員可點「📅 改日期」直接修正日期並同步試算表；若數量或批號填錯，請按「作廢取消」或「作廢重填」。</p>
        </div>
      </div>
      <div class="filter-bar">
        <input type="text" id="ledger-search" class="input" placeholder="搜尋單號、型號、批號、製程、訂單或操作員..." value="${E.escapeHtml(CState.ledgerSearch)}" />
        <div class="chip-group" id="ledger-status-chips">
          ${chips.map(c => `<button type="button" class="chip ${CState.ledgerStatus === c.id ? 'active' : ''}" data-lstatus="${c.id}">${c.label}</button>`).join('')}
        </div>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>單號 / 時間</th><th>類型 / 庫別流向</th><th>型號 / 批號</th>
              <th class="num">良品 / 報廢 / 重工</th><th>耗料・前站WIP・訂單標記</th><th>操作人</th><th>操作</th>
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
        return [tx.txId, tx.itemCode, tx.lotNo, tx.processName, tx.operatorAlias, tx.txDate, tx.schedId, tx.orderTag].join(' ').toLowerCase().includes(kw);
      });

    if (list.length === 0) {
      tbody.innerHTML = `<tr><td colspan="7" class="empty-state">查無符合條件的流水紀錄</td></tr>`;
      return;
    }

    const typeMap = { INBOUND: '進貨', TRANSFER: '調撥', WORKLOG: '報工', OUTBOUND: '出貨', ADJUST: '盤點調整', REVERSAL: '負數沖銷' };
    const isAdmin = S.auth.role === 'admin';

    tbody.innerHTML = list.map(tx => {
      const rowCls = tx.txType === 'REVERSAL' ? 'tx-reversal' : (tx.status === 'VOIDED' ? 'tx-voided' : '');
      const procTxt = tx.processName ? `站${tx.stepSeq} ${tx.processName}${tx.isRework ? '(重工)' : ''}` : '';
      const typeLabel = tx.txType === 'REVERSAL' ? `↩️ 沖銷(${typeMap[tx.reversalOfType] || tx.reversalOfType})` : (typeMap[tx.txType] || tx.txType);
      const flowTag = formatLocationFlow(tx);
      const ordTag = formatOrderTag(tx);
      const consumedTxt = Array.isArray(tx.consumedLots) && tx.consumedLots.length > 0 ? tx.consumedLots.map(c => `${c.itemCode}[${c.lotNo}]×${c.qty}`).join(', ') : '';
      const wipTxt = Array.isArray(tx.consumedWipLots) && tx.consumedWipLots.length > 0 ? tx.consumedWipLots.map(w => `[${w.lotNo}]×${w.qty}`).join(', ') : '';
      const refTxt = tx.refTxId ? `沖銷原單：${tx.refTxId}` : (tx.replacesTxId ? `重填自：${tx.replacesTxId}` : '');

      const canVoid = tx.status === 'ACTIVE' && tx.txType !== 'REVERSAL';
      const actionHtml = canVoid
        ? `<div style="display:flex; gap:6px; flex-wrap:wrap;">
            ${isAdmin ? `<button type="button" class="btn btn-outline btn-sm" data-edit-date-id="${E.escapeHtml(tx.txId)}">📅 改日期</button>` : ''}
            <button type="button" class="btn btn-outline btn-sm" data-void-id="${E.escapeHtml(tx.txId)}">作廢取消</button>
            <button type="button" class="btn btn-warning btn-sm" data-refill-id="${E.escapeHtml(tx.txId)}">作廢重填</button>
          </div>`
        : `<span class="badge ${tx.txType === 'REVERSAL' ? 'badge-red' : 'badge-raw'}">${tx.txType === 'REVERSAL' ? '沖銷憑證' : '已作廢'}</span>`;

      return `
        <tr class="${rowCls}">
          <td><strong>${E.escapeHtml(tx.txId)}</strong><div class="muted">${E.escapeHtml(tx.txDate)} · ${E.formatDateTime(tx.createdAt)}</div></td>
          <td><strong>${E.escapeHtml(typeLabel)}</strong> <span class="badge badge-blue">${E.escapeHtml(flowTag)}</span><div class="muted">${E.escapeHtml(procTxt)}</div></td>
          <td><strong>${E.escapeHtml(tx.itemCode)}</strong><div><code>${E.escapeHtml(tx.lotNo || '--')}</code></div></td>
          <td class="num"><strong>${tx.goodQty}</strong> / <span style="${Number(tx.scrapQty) > 0 ? 'color:var(--red); font-weight:700;' : ''}">${tx.scrapQty || 0}</span> / ${tx.reworkQty || 0}</td>
          <td style="font-size:0.82rem;">
            ${ordTag ? `<div><span class="badge badge-semi">${E.escapeHtml(ordTag)}</span></div>` : ''}
            ${wipTxt ? `<div>前站WIP：${E.escapeHtml(wipTxt)}</div>` : ''}
            ${consumedTxt ? `<div>耗料：${E.escapeHtml(consumedTxt)}</div>` : ''}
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
    if (S.auth.role !== 'admin') return E.showToast('僅限管理員修改交易日期', 'error');
    const orig = S.transactions[txId];
    if (!orig || orig.status !== 'ACTIVE' || orig.txType === 'REVERSAL') return E.showToast('此單據狀態不可修改日期', 'error');

    const wrap = document.createElement('div');
    wrap.className = 'wms-modal-backdrop';
    wrap.innerHTML = `
      <div class="wms-modal">
        <h3>📅 修改交易日期：${E.escapeHtml(txId)}</h3>
        <p class="muted" style="margin-bottom:10px;">
          型號：<strong>${E.escapeHtml(orig.itemCode)}</strong> ｜ 批號：<code>${E.escapeHtml(orig.lotNo || '--')}</code> ｜ 良品數：${orig.goodQty}
        </p>
        <div class="info-callout">
          僅修改交易日期，<strong>不會變動庫存、也不會產生作廢與沖銷單</strong>；異動原因將寫入操作履歷並自動背景同步更新試算表。
        </div>
        <form id="form-edit-tx-date">
          <div class="form-row-2">
            <div><label>原登記日期</label><input type="text" class="input" value="${E.escapeHtml(orig.txDate || '')}" disabled /></div>
            <div><label>修改後新日期</label><input type="date" id="ed-tx-date" class="input" required value="${E.escapeHtml(orig.txDate || E.todayStr())}" /></div>
          </div>
          <div class="form-row">
            <label>修改原因（必填，寫入 Audit Log）</label>
            <input type="text" id="ed-tx-reason" class="input" required placeholder="例如：最初進貨日誤填，依送貨單更正" />
          </div>
          <div class="wms-modal-actions">
            <button type="button" class="btn btn-outline" id="ed-tx-cancel">取消</button>
            <button type="submit" class="btn btn-primary">💾 確認修改並同步試算表</button>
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
      if (!/^\d{4}-\d{2}-\d{2}$/.test(newDate)) return E.showToast('請選擇正確日期', 'error');
      if (newDate === orig.txDate) return E.showToast('新日期與原日期相同，無需修改', 'error');
      if (!reason) return E.showToast('請填寫修改原因', 'error');

      const ts = serverNow(), logId = genId('LOGDT'), qId = genId('QDT');
      const logRec = {
        logId, action: 'TX_DATE_EDIT', refTxId: orig.txId,
        oldDate: orig.txDate || '', newDate,
        operatorEmail: S.auth.email, operatorAlias: S.auth.alias,
        customerOrTarget: '', reason: `修改日期：${orig.txDate || '--'} ➔ ${newDate}（${reason}）`, serverTime: ts
      };

      try {
        await commitMultiPath({
          [`public_view/transactions/${orig.txId}/txDate`]: newDate,
          [`private_console/audit_logs/${logId}`]: logRec,
          [`private_console/sync_queue/${qId}`]: logRec,
          'private_console/sync_flags/mirrorDirty': true
        });
        wrap.remove();
        E.showToast(`單號 ${orig.txId} 日期已改為 ${newDate}，將自動同步試算表！`, 'success');
      } catch (err) {
        E.showToast('修改失敗（請確認 Firebase 已發布最新版 database.rules.json）：' + err.message, 'error');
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
    if (!orig || orig.status !== 'ACTIVE' || orig.txType === 'REVERSAL') return E.showToast('該筆單據不可作廢', 'error');

    const downstreamUsed = checkDownstreamConsumption(orig);
    let warningHtml = '';
    if (downstreamUsed > 0) {
      const lotMap = (orig.location === 'WH') ? S.computed.whLots : S.computed.lots;
      const currentRemain = E.roundQty((lotMap && lotMap[`${orig.itemCode}||${orig.lotNo}`]) || 0);
      const afterRemain = E.roundQty(currentRemain - (Number(orig.goodQty) || 0));
      warningHtml = `⚠️ <strong>連鎖作廢警示</strong>：批號 <code>${E.escapeHtml(orig.lotNo)}</code> 已被後續調撥、報工或出貨消耗 <strong>${downstreamUsed}</strong> 單位！<br>若強制繼續作廢，該批號餘量將變為 <strong>${afterRemain}</strong>${afterRemain < 0 ? '（將觸發負餘量待補帳警報）' : ''}。`;
    }

    const reason = await openReasonModal({
      title: isRefill ? `♻️ 作廢並重填：${origTxId}` : `🗑️ 確認作廢取消：${origTxId}`,
      message: `原單：${orig.itemCode}（${formatLocationFlow(orig)}｜批號 ${orig.lotNo || '--'}）良品 ${orig.goodQty} / 報廢 ${orig.scrapQty || 0} / 重工 ${orig.reworkQty || 0}。系統將自動押入負數沖銷單完整回補。`,
      warningHtml, placeholder: '請輸入取消／更正原因',
      confirmText: isRefill ? '確認作廢並帶入重填' : '確認作廢沖銷'
    });
    if (!reason) return;

    const ts = serverNow();
    const revTxId = genId('REV'), logVoidId = genId('LOGV'), logRevId = genId('LOGR'), qVoidId = genId('QV'), qRevId = genId('QR');
    const revTx = {
      txId: revTxId, txType: 'REVERSAL', reversalOfType: orig.txType, refTxId: orig.txId,
      location: orig.location || 'FLOOR', transferDir: orig.transferDir || '', schedId: orig.schedId || '', orderTag: orig.orderTag || '',
      status: 'ACTIVE', txDate: E.todayStr(), itemCode: orig.itemCode,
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
      [`private_console/audit_logs/${logRevId}`]: { logId: logRevId, action: 'TX_REVERSAL', refTxId: revTxId, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason: `沖銷原單 ${orig.txId}：${reason}`, serverTime: ts },
      [`private_console/sync_queue/${qVoidId}`]: { logId: logVoidId, action: 'TX_VOID', refTxId: orig.txId, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason, serverTime: ts },
      [`private_console/sync_queue/${qRevId}`]: { logId: logRevId, action: 'TX_REVERSAL', refTxId: revTxId, tx: revTx, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason: `沖銷原單 ${orig.txId}：${reason}`, serverTime: ts },
      'private_console/sync_flags/mirrorDirty': true
    };

    if (orig.txType === 'OUTBOUND' && orig.schedId && S.schedules[orig.schedId]) {
      const sc = S.schedules[orig.schedId];
      const backShipped = E.roundQty(Math.max(0, (Number(sc.shippedQty) || 0) - (Number(orig.goodQty) || 0)));
      updates[`public_view/schedules/${orig.schedId}/shippedQty`] = backShipped;
      if (backShipped < Number(sc.qty)) updates[`public_view/schedules/${orig.schedId}/status`] = 'OPEN';
    }

    try {
      await commitMultiPath(updates);
      E.showToast(`已完成作廢並產生沖銷單 ${revTxId}！`, 'success');
      if (isRefill) {
        CState.fieldType = orig.txType;
        CState.replacesTxId = orig.txId;
        E.setActiveTab('field');
        renderFieldPanel({
          txDate: orig.txDate, location: orig.location || 'FLOOR', transferDir: orig.transferDir || 'WH_TO_FLOOR',
          itemCode: orig.itemCode, stepSeq: orig.stepSeq, isRework: orig.isRework,
          goodQty: orig.goodQty, scrapQty: orig.scrapQty, reworkQty: orig.reworkQty,
          lotNo: orig.lotNo, schedId: orig.schedId, orderTag: orig.orderTag,
          consumedLots: orig.consumedLots, consumedWipLots: orig.consumedWipLots, reason: `更正重填原單 ${orig.txId}`
        });
      }
    } catch (err) { E.showToast('作廢失敗：' + err.message, 'error'); }
  }

  /* ==================== 5. 積木式多階製程 BOM 編輯器（含歸回 v1、直編、直刪） ==================== */
  async function handleBomResetV1(outCode) {
    const bom = S.boms && S.boms[outCode];
    if (!bom || (Number(bom.version) || 1) <= 1) return;
    if (!confirm(`確定將「${outCode}」的 BOM 版次從 v${bom.version} 重設回 v1 嗎？`)) return;

    try {
      const ts = serverNow(), logId = genId('LOGBV'), qId = genId('QBV');
      const logRec = {
        logId, action: 'BOM_VERSION_RESET', refTxId: outCode,
        operatorEmail: S.auth.email, operatorAlias: S.auth.alias,
        customerOrTarget: '', reason: `將 BOM 版次從 v${bom.version} 歸回 v1`, serverTime: ts
      };
      await commitMultiPath({
        [`public_view/boms/${outCode}/version`]: 1,
        [`private_console/audit_logs/${logId}`]: logRec,
        [`private_console/sync_queue/${qId}`]: logRec,
        'private_console/sync_flags/mirrorDirty': true
      });
      if (CState.bomDraft && CState.bomDraft.outCode === outCode) {
        CState.bomDraft.version = 1;
        renderBomEditorWorkspace();
      }
      enhancePublicBomCards();
      E.showToast(`「${outCode}」版次已歸回 v1！`, 'success');
    } catch (err) {
      E.showToast('重設版次失敗：' + err.message, 'error');
    }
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
        ${ver > 1 ? `<button type="button" class="btn btn-outline btn-sm" data-reset-v1="${E.escapeHtml(outCode)}">↺ 版次歸回 v1</button>` : ''}
        <button type="button" class="btn btn-outline btn-sm" data-card-edit-bom="${E.escapeHtml(outCode)}">✏️ 修改此配方</button>
        <button type="button" class="btn btn-danger btn-sm" data-card-del-bom="${E.escapeHtml(outCode)}">🗑️ 刪除此配方</button>`;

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
        display: `${c}${name && name !== c ? ' — ' + name : ''} (${hasBom ? '已建BOM' : '尚未建檔'})`,
        badge, badgeCls: hasBom ? 'badge-green' : 'badge-raw',
        searchText: `${c} ${name} ${badge} ${hasBom ? '已建' : '未建'}`.toLowerCase()
      };
    });

    mount.innerHTML = `
      <div class="card bom-studio">
        <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap;">
          <div>
            <h3 style="margin:0;">🧩 管理員積木式「多階製程 BOM 編輯器」</h3>
            <div class="muted">輸入關鍵字可快速搜尋配方與投入材料；下方每張配方卡片可直接「修改 / 刪除 / 歸回 v1」。</div>
          </div>
          <div style="display:flex; gap:8px; align-items:center; flex-wrap:wrap; flex:1; justify-content:flex-end; min-width:280px;">
            <div id="bom-picker-combo" style="min-width:240px; max-width:340px; flex:1;"></div>
            <button type="button" class="btn btn-primary btn-sm" id="btn-open-bom-editor">✏️ 開啟編輯</button>
          </div>
        </div>
        <div id="bom-editor-body" class="${CState.bomEditorOpen ? '' : 'hidden'}"></div>
      </div>`;

    mountSearchCombo(mount.querySelector('#bom-picker-combo'), {
      options: pickerOptions, value: CState.selectedBomPickCode,
      placeholder: '🔍 搜尋型號以編輯或新增 BOM...',
      onChange: (val) => { CState.selectedBomPickCode = val; }
    });
    mount.querySelector('#btn-open-bom-editor').addEventListener('click', () => {
      const code = CState.selectedBomPickCode || pickCodes[0];
      if (!code) return E.showToast('請先建立至少一個半成品(SEMI)或成品(FG)料號', 'error');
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
        display: `${c}${name && name !== c ? ' — ' + name : ''} (${type})`,
        badge: type, badgeCls: type === 'FG' ? 'badge-fg' : (type === 'SEMI' ? 'badge-semi' : 'badge-raw'),
        searchText: `${c} ${name} ${type}`.toLowerCase()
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
      <hr style="border:none; border-top:1px solid var(--border); margin:14px 0;" />
      <div style="display:flex; justify-content:space-between; align-items:center; gap:10px; flex-wrap:wrap;">
        <div>
          <strong style="font-size:1.05rem;">正在編輯：${E.escapeHtml(draft.outCode)}（${E.escapeHtml((S.items[draft.outCode] && S.items[draft.outCode].name) || '尚未建料號主檔')}）</strong>
          <span class="badge badge-blue">現行版本 v${draft.version || 0}</span>
        </div>
        <div class="chip-group">
          <span class="muted" style="align-self:center; margin-right:4px;">快速範本：</span>
          <button type="button" class="chip ${draft.pattern === 'SINGLE_PROCESS' ? 'active' : ''}" data-tpl="SINGLE_PROCESS">單料多製程</button>
          <button type="button" class="chip ${draft.pattern === 'DIRECT_ASSEMBLY' ? 'active' : ''}" data-tpl="DIRECT_ASSEMBLY">多料直接組裝</button>
          <button type="button" class="chip ${draft.pattern === 'MULTI_SEMI' ? 'active' : ''}" data-tpl="MULTI_SEMI">多製程半成品複合組裝</button>
        </div>
      </div>
      <div class="bom-studio-grid">
        <div>
          <div id="bom-steps-list">
            ${draft.steps.map((st, sIdx) => `
              <div class="step-editor-card" data-step-idx="${sIdx}">
                <div class="step-editor-top">
                  <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap;">
                    <span class="badge badge-semi">站 ${st.seq}</span>
                    ${sIdx > 0 ? `<span class="badge badge-blue">自動承接上一站產出</span>` : `<span class="badge badge-raw">首站</span>`}
                    ${sIdx === draft.steps.length - 1 ? `<span class="badge badge-green">最終完工站</span>` : ''}
                  </div>
                  <div style="display:flex; gap:4px;">
                    <button type="button" class="btn btn-outline btn-sm" data-move-up="${sIdx}" ${sIdx === 0 ? 'disabled' : ''}>↑</button>
                    <button type="button" class="btn btn-outline btn-sm" data-move-down="${sIdx}" ${sIdx === draft.steps.length - 1 ? 'disabled' : ''}>↓</button>
                    <button type="button" class="btn btn-danger btn-sm" data-del-step="${sIdx}" ${draft.steps.length <= 1 ? 'disabled' : ''}>刪站</button>
                  </div>
                </div>
                <div class="form-row-2" style="grid-template-columns: 1.4fr 1fr;">
                  <div>
                    <label>標準製程名稱（可打字搜尋）</label>
                    <select class="input st-proc" data-sidx="${sIdx}">
                      ${procNames.map(p => `<option value="${E.escapeHtml(p)}" ${p === st.processName ? 'selected' : ''}>${E.escapeHtml(p)}</option>`).join('')}
                    </select>
                  </div>
                  <div>
                    <label>預估不良率（%）</label>
                    <input type="number" class="input st-scrap" data-sidx="${sIdx}" min="0" max="90" step="0.5" value="${E.roundQty((Number(st.scrapRate) || 0) * 100)}" />
                  </div>
                </div>
                <div style="display:flex; gap:16px; flex-wrap:wrap; margin-bottom:10px; font-size:0.84rem;">
                  <label style="display:flex; align-items:center; gap:5px; cursor:pointer;"><input type="checkbox" class="st-out" data-sidx="${sIdx}" ${st.isOutsourced ? 'checked' : ''} /> 委外加工站</label>
                  <label style="display:flex; align-items:center; gap:5px; cursor:pointer;"><input type="checkbox" class="st-inherit" data-sidx="${sIdx}" ${st.inheritLot ? 'checked' : ''} /> 單批時沿用前批號（多批合併會自動生新批號）</label>
                </div>
                <div>
                  <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;">
                    <label style="margin:0; font-size:0.82rem; font-weight:700; color:var(--muted);">本站投入材料（點框即可打字搜尋料號／品名）</label>
                    <button type="button" class="btn btn-outline btn-sm" data-add-inp="${sIdx}">＋ 新增投入料</button>
                  </div>
                  ${(st.inputs || []).length === 0
                    ? `<div class="muted" style="font-size:0.82rem;">${sIdx === 0 ? '⚠️ 首站尚未指定投入材料' : '（不額外耗料，純對上一站產出加工）'}</div>`
                    : (st.inputs || []).map((inp, iIdx) => `
                        <div class="bom-inp-row">
                          <div class="inp-combo-slot" data-sidx="${sIdx}" data-iidx="${iIdx}" data-cur="${E.escapeHtml(inp.itemCode || '')}"></div>
                          <input type="number" class="input inp-qty" data-sidx="${sIdx}" data-iidx="${iIdx}" step="0.0001" min="0.0001" value="${inp.qtyPerUnit}" placeholder="用量" />
                          <button type="button" class="btn btn-outline btn-sm" data-del-inp="${sIdx}:${iIdx}">✕</button>
                        </div>`).join('')}
                </div>
              </div>`).join('')}
          </div>
          <div style="display:flex; gap:10px; flex-wrap:wrap; margin-top:10px;">
            <button type="button" class="btn btn-outline" id="btn-bom-add-step">＋ 新增下一道製程站</button>
            <button type="button" class="btn btn-success" id="btn-bom-save">💾 執行防呆並儲存配方</button>
            ${hasSavedBom && (Number(draft.version) || 1) > 1 ? `<button type="button" class="btn btn-outline" id="btn-bom-reset-v1">↺ 版次歸回 v1</button>` : ''}
            ${hasSavedBom ? `<button type="button" class="btn btn-danger" id="btn-bom-delete-cur">🗑️ 刪除此配方</button>` : ''}
            <button type="button" class="btn btn-outline" id="btn-bom-close">關閉編輯器</button>
          </div>
        </div>
        <div class="bom-preview-box" id="bom-live-preview"></div>
      </div>`;

    body.querySelectorAll('.inp-combo-slot').forEach(slot => {
      const sIdx = Number(slot.dataset.sidx), iIdx = Number(slot.dataset.iidx);
      mountSearchCombo(slot, {
        options: matOptions, value: slot.dataset.cur, placeholder: '🔍 輸入料號或品名搜尋...',
        onChange: (val) => { draft.steps[sIdx].inputs[iIdx].itemCode = val; renderBomLivePreview(); }
      });
    });

    body.querySelectorAll('[data-tpl]').forEach(btn => btn.addEventListener('click', () => applyBomTemplate(btn.dataset.tpl)));
    body.querySelectorAll('[data-move-up]').forEach(btn => btn.addEventListener('click', () => { const i = Number(btn.dataset.moveUp); if (i > 0) { [draft.steps[i - 1], draft.steps[i]] = [draft.steps[i], draft.steps[i - 1]]; renumberBomSteps(); renderBomEditorWorkspace(); } }));
    body.querySelectorAll('[data-move-down]').forEach(btn => btn.addEventListener('click', () => { const i = Number(btn.dataset.moveDown); if (i < draft.steps.length - 1) { [draft.steps[i], draft.steps[i + 1]] = [draft.steps[i + 1], draft.steps[i]]; renumberBomSteps(); renderBomEditorWorkspace(); } }));
    body.querySelectorAll('[data-del-step]').forEach(btn => btn.addEventListener('click', () => { draft.steps.splice(Number(btn.dataset.delStep), 1); renumberBomSteps(); renderBomEditorWorkspace(); }));
    body.querySelectorAll('[data-add-inp]').forEach(btn => btn.addEventListener('click', () => {
      const sIdx = Number(btn.dataset.addInp);
      if (!matOptions.length) return E.showToast('沒有其他可投入料號', 'error');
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
        return `<div class="preview-tree-item">🧱 <strong>${E.escapeHtml(code)}</strong>（底層料）｜理論 ${E.roundQty(qtyTheo)} / 含損耗 <strong>${E.roundQty(qtyWithScrap)}</strong></div>`;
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
      return `<div class="preview-tree-item">⚙️ <strong>${E.escapeHtml(code)}</strong>（${stepsSorted.length} 站，累積良率 ${E.roundQty(cumYield * 100)}%）${childrenHtml.join('')}</div>`;
    };

    const treeHtml = cycle ? '' : expandTreeHtml(draft.outCode, 1, 1, 0);
    const leafSummaryHtml = Object.keys(leafTotals).map(k => `<li><strong>${E.escapeHtml(k)}</strong>：理論 ${leafTotals[k].theo} ｜ 含損耗建議備料 <strong>${leafTotals[k].scrap}</strong></li>`).join('');

    box.innerHTML = `
      <h4 style="margin:0 0 8px;">🔍 即時多階展階預覽（每產出 1 單位）</h4>
      ${cycle ? `<div class="warn-callout">❌ <strong>偵測到循環參照（禁止存檔）</strong>：${E.escapeHtml(cycle.join(' → '))}</div>` : ''}
      ${activeWips.length ? `<div class="warn-callout" style="background:#fffbeb; border-color:#f59e0b; color:#92400e;">⚠️ 此型號目前有站間 WIP：${activeWips.map(w => `${w.label}=${w.qty}`).join('、')}。</div>` : ''}
      ${!cycle ? `${treeHtml}<hr style="border:none; border-top:1px dashed #cbd5e1; margin:10px 0;" /><div style="font-size:0.85rem;"><strong>底層材料彙總（1 單位 ${E.escapeHtml(draft.outCode)}）：</strong><ul style="margin:6px 0 0 18px; padding:0;">${leafSummaryHtml || '<li>尚未設定任何投入材料</li>'}</ul></div>` : ''}`;
  }

  async function handleBomSave() {
    const body = document.getElementById('bom-editor-body');
    if (body && !resolveAllCalcInputs(body)) return;

    const draft = CState.bomDraft;
    if (!draft || !draft.steps || draft.steps.length === 0) return E.showToast('配方至少需包含 1 道製程站', 'error');
    const cycle = E.checkBomCycle(draft.outCode, draft.steps, S.boms);
    if (cycle) return E.showToast(`禁止存檔：偵測到循環參照 ${cycle.join(' → ')}`, 'error');
    if (!draft.steps[0].inputs || draft.steps[0].inputs.length === 0) return E.showToast('首站必須至少指定 1 項投入材料與數量', 'error');
    for (const st of draft.steps) {
      for (const inp of (st.inputs || [])) {
        if (!inp.itemCode || Number(inp.qtyPerUnit) <= 0) return E.showToast(`站 ${st.seq} 的投入材料用量必須大於 0`, 'error');
      }
    }

    const newSeqSet = new Set(draft.steps.map(s => String(s.seq)));
    const orphanWips = E.getBomStepWip(draft.outCode).filter(w => { const m = w.label.match(/^站(\d+)/); return m && !newSeqSet.has(m[1]); });
    if (orphanWips.length > 0 && !confirm(`⚠️ WIP 殘留防護警示！\n以下站別被刪除但仍有在製品：\n${orphanWips.map(w => `${w.label}：${w.qty}`).join('\n')}\n確定強制覆寫嗎？`)) return;

    const ts = serverNow(), logId = genId('LOGB'), qId = genId('QB');
    const finalBom = { outCode: draft.outCode, pattern: draft.pattern || 'MULTI_SEMI', version: (Number(draft.version) || 0) + 1, steps: draft.steps, updatedAt: ts };
    const logRec = { logId, action: 'BOM_UPDATE', refTxId: draft.outCode, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason: `更新製程 BOM 至 v${finalBom.version}（共 ${finalBom.steps.length} 站）`, serverTime: ts };

    try {
      await commitMultiPath({ [`public_view/boms/${draft.outCode}`]: finalBom, [`private_console/audit_logs/${logId}`]: logRec, [`private_console/sync_queue/${qId}`]: logRec, 'private_console/sync_flags/mirrorDirty': true });
      CState.bomDraft = JSON.parse(JSON.stringify(finalBom));
      E.showToast(`製程 BOM「${draft.outCode}」已儲存為 v${finalBom.version}！`, 'success');
      renderBomEditorWorkspace();
      enhancePublicBomCards();
    } catch (err) { E.showToast('BOM 儲存失敗：' + err.message, 'error'); }
  }

  async function handleBomDelete(outCode) {
    if (!outCode || !S.boms[outCode]) return E.showToast('找不到此配方', 'error');
    const activeWips = E.getBomStepWip(outCode);
    const wipWarn = activeWips.length > 0 ? `\n\n⚠️ 注意：此型號目前仍有站間 WIP（${activeWips.map(w => `${w.label}=${w.qty}`).join('、')}）！` : '';
    if (!confirm(`確定要刪除「${outCode}」的製程 BOM 配方嗎？\n（不會刪除料號主檔與歷史流水帳）${wipWarn}`)) return;

    const ts = serverNow(), logId = genId('LOGBD'), qId = genId('QBD');
    const logRec = { logId, action: 'BOM_DELETE', refTxId: outCode, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason: `刪除製程 BOM 配方：${outCode}`, serverTime: ts };
    try {
      await commitMultiPath({ [`public_view/boms/${outCode}`]: null, [`private_console/audit_logs/${logId}`]: logRec, [`private_console/sync_queue/${qId}`]: logRec, 'private_console/sync_flags/mirrorDirty': true });
      if (CState.bomDraft && CState.bomDraft.outCode === outCode) { CState.bomEditorOpen = false; CState.bomDraft = null; }
      if (CState.selectedBomPickCode === outCode) CState.selectedBomPickCode = '';
      renderBomEditorContainer();
      enhancePublicBomCards();
      E.showToast(`已刪除製程 BOM「${outCode}」`, 'success');
    } catch (err) { E.showToast('刪除 BOM 失敗：' + err.message, 'error'); }
  }

  /* ==================== 6. 管理員主控台（自訂訂單號排程／料號／白名單／Audit Log） ==================== */
  function renderAdminPanel() {
    const mount = document.getElementById('console-admin-mount');
    if (!mount || S.auth.role !== 'admin') return;

    const tabs = [
      { id: 'schedules', label: '📅 出貨排程管理（訂單號／修改）' },
      { id: 'items', label: '📦 料號主檔管理（增/修/更名/刪）' },
      { id: 'whitelist', label: '🔐 Gmail 白名單權限' },
      { id: 'audit', label: '🕵️ 完整操作履歷 (Audit Log)' }
    ];

    mount.innerHTML = `
      <div class="panel-header"><div><h2>🛡️ 管理員主控台</h2><p class="muted">建立的訂單排程會同步出現在公開「📅 出貨月曆」與 7 天前倒數提醒列，並背景回寫試算表。</p></div></div>
      <div class="subtab-bar">${tabs.map(t => `<button type="button" class="subtab-btn ${CState.adminSubTab === t.id ? 'active' : ''}" data-admintab="${t.id}">${t.label}</button>`).join('')}</div>
      <div id="admin-sub-content"></div>`;

    mount.querySelectorAll('[data-admintab]').forEach(btn => btn.addEventListener('click', () => { CState.adminSubTab = btn.dataset.admintab; renderAdminPanel(); }));
    const box = mount.querySelector('#admin-sub-content');
    if (CState.adminSubTab === 'schedules') renderAdminSchedules(box);
    else if (CState.adminSubTab === 'items') renderAdminItems(box);
    else if (CState.adminSubTab === 'whitelist') renderAdminWhitelist(box);
    else renderAdminAudit(box);
  }

  function renderAdminSchedules(box) {
    const list = Object.values(S.schedules || {}).sort((a, b) => String(a.dueDate || '').localeCompare(String(b.dueDate || '')));
    const lightIco = { GREEN: '🟢', YELLOW: '🟡', RED: '🔴', CLOSED: '⚪' };

    box.innerHTML = `
      <div class="card" style="margin-bottom:14px;">
        <h3>＋ 新增正式出貨排程（自訂訂單號碼，自動同步公開月曆與 7 天前提醒）</h3>
        <form id="form-add-sched">
          <div class="form-row-2" style="grid-template-columns: 1.2fr 1.5fr 0.9fr;">
            <div>
              <label>訂單號碼（必填，不可含 . $ # [ ] /）</label>
              <input type="text" id="sc-order-no" class="input" required placeholder="例如 PO-20261215-01" />
            </div>
            <div>
              <label>出貨型號（可打字搜尋）</label>
              <select id="sc-item" class="input" required>${buildItemOptionsHtml(['FG', 'SEMI'], '', 'DUAL')}</select>
            </div>
            <div>
              <label>排程出貨數（支援算式）</label>
              <input type="number" id="sc-qty" class="input" min="0.0001" required value="30" />
            </div>
          </div>
          <div class="form-row-2" style="grid-template-columns: 1fr 0.7fr 1.6fr auto; align-items:end;">
            <div>
              <label>預計出貨日</label>
              <input type="date" id="sc-date" class="input" required value="${E.todayStr(7)}" />
            </div>
            <div>
              <label>優先權（1 最高）</label>
              <input type="number" id="sc-prio" class="input" min="1" max="99" value="1" />
            </div>
            <div>
              <label>備註</label>
              <input type="text" id="sc-note" class="input" placeholder="例如 客戶急件／分批出貨" />
            </div>
            <button type="submit" class="btn btn-primary">＋ 建立訂單排程</button>
          </div>
        </form>
      </div>

      <div class="table-wrap">
        <table class="data-table">
          <thead>
            <tr>
              <th>訂單號碼</th><th>預計出貨日 / 倒數</th><th>型號</th>
              <th class="num">已出 / 排程（欠數）</th><th>備料狀況</th><th>優先</th><th>狀態</th><th>操作</th>
            </tr>
          </thead>
          <tbody>
            ${list.length === 0 ? `<tr><td colspan="8" class="empty-state">尚無排程</td></tr>` : list.map(s => {
              const p = getScheduleStatusPack(s.schedId);
              const badgeCls = p && p.light === 'GREEN' ? 'badge-green' : (p && p.light === 'YELLOW' ? 'badge-yellow' : (p && p.light === 'RED' ? 'badge-red' : 'badge-raw'));
              return `
                <tr>
                  <td>
                    <strong>${E.escapeHtml(s.schedId)}</strong>
                    ${s.note ? `<div class="muted" style="font-size:0.76rem;">${E.escapeHtml(s.note)}</div>` : ''}
                  </td>
                  <td>
                    <strong>${E.escapeHtml(s.dueDate)}</strong>
                    <div>${formatCountdownBadge(s.dueDate, p ? p.isClosed : false)}</div>
                  </td>
                  <td>
                    <strong>${E.escapeHtml(s.itemCode)}</strong>
                    <div class="muted" style="font-size:0.76rem;">${E.escapeHtml((S.items[s.itemCode] && S.items[s.itemCode].name) || '')}</div>
                  </td>
                  <td class="num">${p ? p.shippedQty : 0} / <strong>${p ? p.qty : s.qty}</strong>（欠 ${p ? p.remaining : 0}）</td>
                  <td><span class="badge ${badgeCls}">${p ? `${lightIco[p.light] || ''} ${E.escapeHtml(p.shortTag)}` : '--'}</span></td>
                  <td>P${s.priority || 1}</td>
                  <td><span class="badge ${s.status === 'CLOSED' ? 'badge-raw' : 'badge-green'}">${s.status || 'OPEN'}</span></td>
                  <td>
                    <div style="display:flex; gap:5px; flex-wrap:wrap;">
                      <button type="button" class="btn btn-outline btn-sm" data-view-sched="${E.escapeHtml(s.schedId)}">🔍 狀況</button>
                      <button type="button" class="btn btn-primary btn-sm" data-edit-sched="${E.escapeHtml(s.schedId)}">✏️ 修改</button>
                      <button type="button" class="btn btn-outline btn-sm" data-toggle-sched="${E.escapeHtml(s.schedId)}">${s.status === 'CLOSED' ? '重開' : '結案'}</button>
                      <button type="button" class="btn btn-danger btn-sm" data-del-sched="${E.escapeHtml(s.schedId)}">🗑️</button>
                    </div>
                  </td>
                </tr>`;
            }).join('')}
          </tbody>
        </table>
      </div>`;

    box.querySelector('#form-add-sched').addEventListener('submit', async e => {
      e.preventDefault();
      const orderNo = box.querySelector('#sc-order-no').value.trim();
      if (!orderNo || /[.$#\[\]\/]/.test(orderNo)) {
        return E.showToast('訂單號碼不可空白或包含 . $ # [ ] / 符號', 'error');
      }
      if (S.schedules && S.schedules[orderNo]) {
        return E.showToast(`訂單號碼「${orderNo}」已存在！若要變更出貨日或數量，請點下方「✏️ 修改」`, 'error');
      }
      const qty = E.roundQty(parseNumOrExpr(box.querySelector('#sc-qty').value, 0));
      if (qty <= 0) return E.showToast('排程出貨數必須大於 0', 'error');

      const ts = serverNow(), logId = genId('LOGS'), qId = genId('QS');
      const rec = {
        schedId: orderNo,
        itemCode: box.querySelector('#sc-item').value,
        qty,
        shippedQty: 0,
        dueDate: box.querySelector('#sc-date').value,
        priority: Number(parseNumOrExpr(box.querySelector('#sc-prio').value, 1)) || 1,
        status: 'OPEN',
        note: box.querySelector('#sc-note').value.trim(),
        updatedAt: ts
      };
      const logRec = {
        logId, action: 'SCHED_CREATE', refTxId: orderNo,
        operatorEmail: S.auth.email, operatorAlias: S.auth.alias,
        customerOrTarget: '', reason: `建立訂單排程 ${orderNo}：${rec.itemCode}×${rec.qty}（預計 ${rec.dueDate}）`, serverTime: ts
      };
      try {
        await commitMultiPath({
          [`public_view/schedules/${orderNo}`]: rec,
          [`private_console/audit_logs/${logId}`]: logRec,
          [`private_console/sync_queue/${qId}`]: logRec,
          'private_console/sync_flags/mirrorDirty': true
        });
        E.showToast(`訂單排程「${orderNo}」已建立並同步月曆！`, 'success');
        renderAdminPanel();
      } catch (err) {
        E.showToast('建立排程失敗：' + err.message, 'error');
      }
    });

    box.querySelectorAll('[data-view-sched]').forEach(btn => btn.addEventListener('click', () => openScheduleDetailModal(btn.dataset.viewSched)));
    box.querySelectorAll('[data-edit-sched]').forEach(btn => btn.addEventListener('click', () => openEditScheduleModal(btn.dataset.editSched)));
    box.querySelectorAll('[data-del-sched]').forEach(btn => btn.addEventListener('click', () => handleDeleteSchedule(btn.dataset.delSched)));
    box.querySelectorAll('[data-toggle-sched]').forEach(btn => btn.addEventListener('click', async () => {
      const id = btn.dataset.toggleSched, sc = S.schedules[id];
      if (!sc) return;
      const nextStatus = sc.status === 'CLOSED' ? 'OPEN' : 'CLOSED';
      const ts = serverNow(), logId = genId('LOGS'), qId = genId('QS');
      const logRec = {
        logId, action: 'SCHED_UPDATE', refTxId: id,
        operatorEmail: S.auth.email, operatorAlias: S.auth.alias,
        customerOrTarget: '', reason: `變更訂單 ${id} 狀態為 ${nextStatus}`, serverTime: ts
      };
      await commitMultiPath({
        [`public_view/schedules/${id}/status`]: nextStatus,
        [`private_console/audit_logs/${logId}`]: logRec,
        [`private_console/sync_queue/${qId}`]: logRec,
        'private_console/sync_flags/mirrorDirty': true
      });
      E.showToast(`訂單 ${id} 已變更為 ${nextStatus}`);
      renderAdminPanel();
    }));

    scanAndEnhanceAllControls(box);
  }

  function openEditScheduleModal(origSchedId) {
    if (S.auth.role !== 'admin') return E.showToast('僅限管理員修改出貨排程', 'error');
    const sc = S.schedules && S.schedules[origSchedId];
    if (!sc) return E.showToast('找不到此筆排程', 'error');

    const wrap = document.createElement('div');
    wrap.className = 'wms-modal-backdrop';
    wrap.innerHTML = `
      <div class="wms-modal">
        <h3>✏️ 修改出貨排程：${E.escapeHtml(origSchedId)}</h3>
        <div class="info-callout">
          可直接修改<strong>訂單號碼、預計出貨日、排程出貨數、已出貨數、優先權或狀態</strong>；儲存後公開月曆、7 天倒數提醒與試算表都會同步更新。
        </div>
        <form id="form-edit-sched-modal">
          <div class="form-row-2">
            <div>
              <label>訂單號碼（不可含 . $ # [ ] /）</label>
              <input type="text" id="ed-sc-id" class="input" required value="${E.escapeHtml(sc.schedId)}" />
            </div>
            <div>
              <label>預計出貨日</label>
              <input type="date" id="ed-sc-date" class="input" required value="${E.escapeHtml(sc.dueDate || E.todayStr())}" />
            </div>
          </div>
          <div class="form-row">
            <label>出貨型號（可打字搜尋）</label>
            <select id="ed-sc-item" class="input" required>${buildItemOptionsHtml(['FG', 'SEMI'], sc.itemCode, 'DUAL')}</select>
          </div>
          <div class="form-row-2" style="grid-template-columns: repeat(3, 1fr);">
            <div>
              <label>排程出貨數（支援算式）</label>
              <input type="number" id="ed-sc-qty" class="input" min="0.0001" required value="${Number(sc.qty) || 0}" />
            </div>
            <div>
              <label>已出貨數</label>
              <input type="number" id="ed-sc-shipped" class="input" min="0" required value="${Number(sc.shippedQty) || 0}" />
            </div>
            <div>
              <label>優先權（1 最高）</label>
              <input type="number" id="ed-sc-prio" class="input" min="1" max="99" value="${Number(sc.priority) || 1}" />
            </div>
          </div>
          <div class="form-row-2">
            <div>
              <label>排程狀態</label>
              <select id="ed-sc-status" class="input">
                <option value="OPEN" ${sc.status !== 'CLOSED' ? 'selected' : ''}>OPEN（待出貨）</option>
                <option value="CLOSED" ${sc.status === 'CLOSED' ? 'selected' : ''}>CLOSED（已結案）</option>
              </select>
            </div>
            <div>
              <label>備註</label>
              <input type="text" id="ed-sc-note" class="input" value="${E.escapeHtml(sc.note || '')}" />
            </div>
          </div>
          <div class="form-row">
            <label>修改原因（選填，寫入 Audit Log）</label>
            <input type="text" id="ed-sc-reason" class="input" placeholder="例如：客戶通知延後交期／追加數量" />
          </div>
          <div class="wms-modal-actions">
            <button type="button" class="btn btn-outline" id="ed-sc-cancel">取消</button>
            <button type="submit" class="btn btn-primary">💾 儲存修改並同步月曆</button>
          </div>
        </form>
      </div>`;

    document.body.appendChild(wrap);
    scanAndEnhanceAllControls(wrap);

    wrap.querySelector('#ed-sc-cancel').addEventListener('click', () => wrap.remove());
    wrap.querySelector('#form-edit-sched-modal').addEventListener('submit', async e => {
      e.preventDefault();
      const newId = wrap.querySelector('#ed-sc-id').value.trim();
      if (!newId || /[.$#\[\]\/]/.test(newId)) return E.showToast('訂單號碼格式不合法', 'error');
      if (newId !== origSchedId && S.schedules && S.schedules[newId]) {
        return E.showToast(`訂單號碼「${newId}」已存在，無法重複`, 'error');
      }

      const newQty = E.roundQty(parseNumOrExpr(wrap.querySelector('#ed-sc-qty').value, 0));
      const newShipped = E.roundQty(parseNumOrExpr(wrap.querySelector('#ed-sc-shipped').value, 0));
      if (newQty <= 0) return E.showToast('排程出貨數必須大於 0', 'error');
      if (newShipped < 0) return E.showToast('已出貨數不可小於 0', 'error');

      const newDate = wrap.querySelector('#ed-sc-date').value;
      const newItem = wrap.querySelector('#ed-sc-item').value;
      const newPrio = Number(parseNumOrExpr(wrap.querySelector('#ed-sc-prio').value, 1)) || 1;
      let newStatus = wrap.querySelector('#ed-sc-status').value;
      if (newStatus === 'OPEN' && newShipped >= newQty) newStatus = 'CLOSED';
      const newNote = wrap.querySelector('#ed-sc-note').value.trim();
      const userReason = wrap.querySelector('#ed-sc-reason').value.trim();

      const changes = [];
      if (newId !== origSchedId) changes.push(`單號 ${origSchedId}➔${newId}`);
      if (newDate !== sc.dueDate) changes.push(`出貨日 ${sc.dueDate}➔${newDate}`);
      if (newQty !== Number(sc.qty)) changes.push(`排程數 ${sc.qty}➔${newQty}`);
      if (newShipped !== (Number(sc.shippedQty) || 0)) changes.push(`已出 ${sc.shippedQty || 0}➔${newShipped}`);
      if (newItem !== sc.itemCode) changes.push(`型號 ${sc.itemCode}➔${newItem}`);
      if (newStatus !== sc.status) changes.push(`狀態 ${sc.status}➔${newStatus}`);

      const ts = serverNow(), logId = genId('LOGS'), qId = genId('QS');
      const updatedRec = {
        schedId: newId,
        itemCode: newItem,
        qty: newQty,
        shippedQty: newShipped,
        dueDate: newDate,
        priority: newPrio,
        status: newStatus,
        note: newNote,
        updatedAt: ts
      };

      const updates = {};
      updates[`public_view/schedules/${newId}`] = updatedRec;
      if (newId !== origSchedId) {
        updates[`public_view/schedules/${origSchedId}`] = null;
        // 同步更新已綁定舊訂單號的交易紀錄
        Object.keys(S.transactions || {}).forEach(txId => {
          const tx = S.transactions[txId];
          if (tx && tx.schedId === origSchedId) {
            updates[`public_view/transactions/${txId}/schedId`] = newId;
          }
        });
      }

      const reasonSummary = [changes.join('、') || '更新備註/優先權', userReason].filter(Boolean).join('｜');
      const logRec = {
        logId, action: 'SCHED_UPDATE', refTxId: newId,
        operatorEmail: S.auth.email, operatorAlias: S.auth.alias,
        customerOrTarget: '', reason: reasonSummary, serverTime: ts
      };
      updates[`private_console/audit_logs/${logId}`] = logRec;
      updates[`private_console/sync_queue/${qId}`] = logRec;
      updates['private_console/sync_flags/mirrorDirty'] = true;

      try {
        await commitMultiPath(updates);
        wrap.remove();
        E.showToast(`訂單排程「${newId}」已更新，月曆與試算表將同步刷新！`, 'success');
        renderAdminPanel();
      } catch (err) {
        E.showToast('更新排程失敗：' + err.message, 'error');
      }
    });
  }

  async function handleDeleteSchedule(schedId) {
    const sc = S.schedules && S.schedules[schedId];
    if (!sc) return;
    const relCount = Object.values(S.transactions || {}).filter(tx => tx && tx.status === 'ACTIVE' && tx.schedId === schedId).length;
    const relWarn = relCount > 0 ? `\n\n⚠️ 注意：有 ${relCount} 筆歷史出貨／入庫單曾關聯此訂單號（刪除排程不會刪除那些流水帳）。` : '';
    if (!confirm(`確定要刪除訂單排程「${schedId}」（${sc.itemCode} × ${sc.qty}，${sc.dueDate}）嗎？${relWarn}`)) return;

    const ts = serverNow(), logId = genId('LOGSD'), qId = genId('QSD');
    const logRec = {
      logId, action: 'SCHED_DELETE', refTxId: schedId,
      operatorEmail: S.auth.email, operatorAlias: S.auth.alias,
      customerOrTarget: '', reason: `刪除排程 ${schedId}（${sc.itemCode}×${sc.qty}）`, serverTime: ts
    };
    try {
      await commitMultiPath({
        [`public_view/schedules/${schedId}`]: null,
        [`private_console/audit_logs/${logId}`]: logRec,
        [`private_console/sync_queue/${qId}`]: logRec,
        'private_console/sync_flags/mirrorDirty': true
      });
      E.showToast(`已刪除訂單排程「${schedId}」`, 'success');
      renderAdminPanel();
    } catch (err) {
      E.showToast('刪除排程失敗：' + err.message, 'error');
    }
  }

  function renderAdminItems(box) {
    const codes = Object.keys(S.items || {}).sort();
    box.innerHTML = `
      <div class="card" style="margin-bottom:14px;">
        <h3>＋ 新增料號（雙向增量同步回試算表 01_料號與期初主檔）</h3>
        <form id="form-add-item">
          <div class="form-row-2" style="grid-template-columns: repeat(3, 1fr);">
            <div><label>型號代碼（不可含 . $ # [ ] /）</label><input type="text" id="it-code" class="input" required placeholder="例如 B-SEMI" /></div>
            <div><label>品名規格</label><input type="text" id="it-name" class="input" required placeholder="例如 B-半成品(雷雕)" /></div>
            <div><label>類別</label><select id="it-type" class="input"><option value="RAW">原料 RAW</option><option value="SEMI">半成品 SEMI</option><option value="FG">成品 FG</option></select></div>
          </div>
          <div class="form-row-2" style="grid-template-columns: repeat(4, 1fr);">
            <div><label>單位</label><input type="text" id="it-unit" class="input" value="顆" /></div>
            <div><label>🏬 庫房期初</label><input type="number" id="it-wh-init" class="input" step="0.0001" value="0" /></div>
            <div><label>🏭 現場期初</label><input type="number" id="it-init" class="input" step="0.0001" value="0" /></div>
            <div><label>安全庫存</label><input type="number" id="it-safe" class="input" step="0.0001" value="20" /></div>
          </div>
          <div class="form-row-2" style="grid-template-columns: 1fr auto; align-items:end;">
            <div><label>備註</label><input type="text" id="it-note" class="input" placeholder="選填" /></div>
            <button type="submit" class="btn btn-primary">＋ 建立料號</button>
          </div>
        </form>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>型號 / 品名</th><th>類別</th><th class="num">🏬庫房期初 / 🏭現場期初</th><th class="num">安全庫存</th><th>狀態 / 關聯數</th><th>管理操作</th></tr></thead>
          <tbody>
            ${codes.length === 0 ? `<tr><td colspan="6" class="empty-state">尚無任何料號</td></tr>` : codes.map(code => {
              const it = S.items[code], usage = E.getItemUsage(code);
              return `
                <tr style="${it.archived ? 'opacity:0.65; background:#f8fafc;' : ''}">
                  <td><strong>${E.escapeHtml(code)}</strong><div class="muted">${E.escapeHtml(it.name || '')}</div></td>
                  <td><span class="badge ${it.type === 'FG' ? 'badge-fg' : (it.type === 'SEMI' ? 'badge-semi' : 'badge-raw')}">${E.escapeHtml(it.type)}</span></td>
                  <td class="num">🏬 ${Number(it.whInitialQty) || 0} / 🏭 ${Number(it.initialQty) || 0} ${E.escapeHtml(it.unit || '')}</td>
                  <td class="num">${Number(it.safetyStock) || 0}</td>
                  <td><span class="badge ${it.archived ? 'badge-raw' : 'badge-green'}">${it.archived ? '已停用封存' : '啟用中'}</span><div class="muted" style="font-size:0.76rem;">單據 ${usage.txCount}｜BOM ${usage.bomRefs.length}｜排程 ${usage.schedCount}</div></td>
                  <td>
                    <div style="display:flex; gap:5px; flex-wrap:wrap;">
                      <button type="button" class="btn btn-outline btn-sm" data-edit-item="${E.escapeHtml(code)}">✏️ 編輯</button>
                      <button type="button" class="btn btn-outline btn-sm" data-rename-item="${E.escapeHtml(code)}">🔤 改料號</button>
                      <button type="button" class="btn btn-warning btn-sm" data-archive-item="${E.escapeHtml(code)}">${it.archived ? '重新啟用' : '停用'}</button>
                      ${usage.canHardDelete ? `<button type="button" class="btn btn-danger btn-sm" data-delete-item="${E.escapeHtml(code)}">🗑️ 刪除</button>` : `<button type="button" class="btn btn-outline btn-sm" disabled title="已有關聯紀錄，請改用停用">🔒 不可刪</button>`}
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
        unit: box.querySelector('#it-unit').value.trim() || '顆',
        whInitialQty: E.roundQty(parseNumOrExpr(box.querySelector('#it-wh-init').value, 0)),
        initialQty: E.roundQty(parseNumOrExpr(box.querySelector('#it-init').value, 0)),
        safetyStock: E.roundQty(parseNumOrExpr(box.querySelector('#it-safe').value, 0)),
        note: box.querySelector('#it-note').value.trim(), archived: false, updatedAt: ts
      };
      const logRec = { logId, action: 'ITEM_UPSERT', refTxId: code, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason: `新增料號 ${code} (${rec.name})`, serverTime: ts };
      await commitMultiPath({ [`public_view/items/${code}`]: rec, [`private_console/audit_logs/${logId}`]: logRec, [`private_console/sync_queue/${qId}`]: logRec, 'private_console/sync_flags/itemsDirty': true, 'private_console/sync_flags/mirrorDirty': true });
      E.showToast(`料號 ${code} 已建立！`, 'success');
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
        <h3>✏️ 編輯料號規格：${E.escapeHtml(code)}</h3>
        <form id="form-edit-item-modal">
          <div class="form-row"><label>品名規格</label><input type="text" id="ed-name" class="input" required value="${E.escapeHtml(it.name || '')}" /></div>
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
            <button type="submit" class="btn btn-primary">💾 儲存並同步試算表</button>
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
        unit: wrap.querySelector('#ed-unit').value.trim() || '顆',
        whInitialQty: E.roundQty(parseNumOrExpr(wrap.querySelector('#ed-wh-init').value, 0)),
        initialQty: E.roundQty(parseNumOrExpr(wrap.querySelector('#ed-init').value, 0)),
        safetyStock: E.roundQty(parseNumOrExpr(wrap.querySelector('#ed-safe').value, 0)),
        note: wrap.querySelector('#ed-note').value.trim(), updatedAt: ts
      };
      const logRec = { logId, action: 'ITEM_UPSERT', refTxId: code, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason: `更新料號規格 ${code} (${updated.name})`, serverTime: ts };
      await commitMultiPath({ [`public_view/items/${code}`]: updated, [`private_console/audit_logs/${logId}`]: logRec, [`private_console/sync_queue/${qId}`]: logRec, 'private_console/sync_flags/itemsDirty': true, 'private_console/sync_flags/mirrorDirty': true });
      wrap.remove();
      E.showToast(`料號 ${code} 已更新！`, 'success');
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
        <h3>🔤 變更型號代碼（原子遷移）</h3>
        <p class="muted">原代碼：<strong>${E.escapeHtml(oldCode)}</strong>（${E.escapeHtml(it.name || '')}）</p>
        <div class="info-callout">將同步遷移：料號主檔 ＋ BOM <strong>${usage.bomRefs.length}</strong> 筆 ＋ 排程 <strong>${usage.schedCount}</strong> 筆 ＋ 單據 <strong>${usage.txCount}</strong> 筆，並回寫試算表。</div>
        <div class="form-row"><label>輸入新的型號代碼（不可含 . $ # [ ] /）</label><input type="text" id="rn-new-code" class="input" required placeholder="例如 ${E.escapeHtml(oldCode)}-V2" /></div>
        <div class="form-row"><label>更名原因（必填）</label><input type="text" id="rn-reason" class="input" required placeholder="例如 配合 ERP 料號編碼統一" /></div>
        <div class="wms-modal-actions">
          <button type="button" class="btn btn-outline" id="rn-cancel">取消</button>
          <button type="button" class="btn btn-primary" id="rn-ok">🔤 確認原子更名遷移</button>
        </div>
      </div>`;
    document.body.appendChild(wrap);
    wrap.querySelector('#rn-cancel').addEventListener('click', () => wrap.remove());
    wrap.querySelector('#rn-ok').addEventListener('click', async () => {
      const newCode = wrap.querySelector('#rn-new-code').value.trim(), reason = wrap.querySelector('#rn-reason').value.trim();
      if (!newCode || /[.$#\[\]\/]/.test(newCode)) return E.showToast('新代碼格式不合法', 'error');
      if (newCode === oldCode) return E.showToast('新代碼與原代碼相同', 'error');
      if (S.items[newCode]) return E.showToast(`新代碼「${newCode}」已存在`, 'error');
      if (!reason) return E.showToast('請填寫更名原因', 'error');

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

      try { await commitMultiPath(updates); wrap.remove(); E.showToast(`已完成原子更名：${oldCode} ➔ ${newCode}`, 'success'); renderAdminPanel(); }
      catch (err) { E.showToast('更名遷移失敗：' + err.message, 'error'); }
    });
  }

  async function handleToggleArchiveItem(code) {
    const it = S.items[code];
    if (!it) return;
    const nextArchived = !it.archived, ts = serverNow(), logId = genId('LOGA'), qId = genId('QA');
    const logRec = { logId, action: 'ITEM_ARCHIVE', refTxId: code, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason: `${nextArchived ? '停用封存' : '重新啟用'}料號 ${code}`, serverTime: ts };
    await commitMultiPath({ [`public_view/items/${code}/archived`]: nextArchived, [`public_view/items/${code}/updatedAt`]: ts, [`private_console/audit_logs/${logId}`]: logRec, [`private_console/sync_queue/${qId}`]: logRec, 'private_console/sync_flags/itemsDirty': true, 'private_console/sync_flags/mirrorDirty': true });
    E.showToast(`料號 ${code} 已${nextArchived ? '停用封存' : '重新啟用'}`);
    renderAdminPanel();
  }

  async function handleHardDeleteItem(code) {
    if (!E.getItemUsage(code).canHardDelete) return E.showToast('此料號已有關聯紀錄，請改用停用', 'error');
    if (!confirm(`確定要永久刪除完全未使用的料號「${code}」嗎？`)) return;
    const ts = serverNow(), logId = genId('LOGD'), qId = genId('QD');
    const logRec = { logId, action: 'ITEM_DELETE', refTxId: code, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason: `硬刪未使用料號 ${code}`, serverTime: ts };
    await commitMultiPath({ [`public_view/items/${code}`]: null, [`private_console/audit_logs/${logId}`]: logRec, [`private_console/sync_queue/${qId}`]: logRec, 'private_console/sync_flags/itemsDirty': true, 'private_console/sync_flags/mirrorDirty': true });
    E.showToast(`已刪除未使用料號 ${code}`, 'success');
    renderAdminPanel();
  }

  function renderAdminWhitelist(box) {
    const entries = Object.keys(CState.whitelist || {}).map(k => ({ key: k, ...CState.whitelist[k] }));
    box.innerHTML = `
      <div class="card" style="margin-bottom:14px;">
        <h3>＋ 開通新 Gmail 寫入權限</h3>
        <form id="form-add-wl">
          <div class="form-row-2" style="grid-template-columns: 1.5fr 1fr 1fr auto; align-items:end;">
            <div><label>使用者 Gmail</label><input type="email" id="wl-email" class="input" required placeholder="colleague@gmail.com" /></div>
            <div><label>公開頁面顯示代號</label><input type="text" id="wl-alias" class="input" required placeholder="例如 現場-03" /></div>
            <div><label>角色等級</label><select id="wl-role" class="input"><option value="operator">操作員（進出貨／調撥／報工／作廢）</option><option value="admin">管理員（含排程、料號、改日期、BOM 與權限）</option></select></div>
            <button type="submit" class="btn btn-primary">＋ 立即開通</button>
          </div>
        </form>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>Gmail</th><th>公開代號</th><th>角色</th><th>狀態</th><th>操作</th></tr></thead>
          <tbody>
            ${entries.map(u => `
              <tr>
                <td><strong>${E.escapeHtml(u.email)}</strong></td><td>${E.escapeHtml(u.alias)}</td>
                <td><span class="badge ${u.role === 'admin' ? 'badge-semi' : 'badge-blue'}">${u.role === 'admin' ? '管理員' : '操作員'}</span></td>
                <td><span class="badge ${u.active ? 'badge-green' : 'badge-red'}">${u.active ? '已開通' : '已停權'}</span></td>
                <td>${u.email.toLowerCase() === S.auth.email.toLowerCase() ? '<span class="muted">（目前登入帳號）</span>' : `<button type="button" class="btn btn-outline btn-sm" data-toggle-wl="${E.escapeHtml(u.key)}">${u.active ? '停權' : '重新開通'}</button>`}</td>
              </tr>`).join('')}
          </tbody>
        </table>
      </div>`;

    box.querySelector('#form-add-wl').addEventListener('submit', async e => {
      e.preventDefault();
      const email = box.querySelector('#wl-email').value.trim().toLowerCase(), alias = box.querySelector('#wl-alias').value.trim(), role = box.querySelector('#wl-role').value;
      const key = emailToKey(email), ts = serverNow(), logId = genId('LOGW');
      await commitMultiPath({ [`private_console/whitelist/${key}`]: { email, alias, role, active: true, addedAt: ts }, [`private_console/audit_logs/${logId}`]: { logId, action: 'WHITELIST_ADD', refTxId: email, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason: `開通 ${email}（${alias} / ${role}）`, serverTime: ts } });
      E.showToast(`已開通 ${email}`, 'success');
      renderAdminPanel();
    });
    box.querySelectorAll('[data-toggle-wl]').forEach(btn => btn.addEventListener('click', async () => {
      const key = btn.dataset.toggleWl, u = CState.whitelist[key];
      if (!u) return;
      const nextActive = !u.active, ts = serverNow(), logId = genId('LOGW');
      await commitMultiPath({ [`private_console/whitelist/${key}/active`]: nextActive, [`private_console/audit_logs/${logId}`]: { logId, action: 'WHITELIST_TOGGLE', refTxId: u.email, operatorEmail: S.auth.email, operatorAlias: S.auth.alias, customerOrTarget: '', reason: `${nextActive ? '重新開通' : '停權'} ${u.email}`, serverTime: ts } });
      E.showToast(`${u.email} 已${nextActive ? '開通' : '停權'}`);
      renderAdminPanel();
    }));
    scanAndEnhanceAllControls(box);
  }

  function renderAdminAudit(box) {
    const logs = Object.values(CState.auditLogs || {}).sort((a, b) => (b.serverTime || 0) - (a.serverTime || 0));
    box.innerHTML = `
      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>伺服器時間</th><th>動作</th><th>關聯單號</th><th>填表人 Gmail（僅管理員可見）</th><th>對象/流向</th><th>原因/備註</th></tr></thead>
          <tbody>
            ${logs.length === 0 ? `<tr><td colspan="6" class="empty-state">尚無操作履歷</td></tr>` : logs.map(l => `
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
    ensureCalendarShell();       // 免登入即掛載公開「📅 出貨月曆」與 7 天提醒橫幅
    startGlobalDomEnhancer();    // 免登入即接管全站打字搜尋選單 ＋ 數字欄算式計算機
    enhancePublicBomCards();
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
      renderGlobalReminderBanner();
      renderPublicCalendar();

      if (!S.auth.isAuthorized) return;
      renderLedgerTableBody();
      if (S.auth.role === 'admin') {
        enhancePublicBomCards();
        if (CState.bomEditorOpen) renderBomLivePreview();
        if (S.ui.activeTab === 'admin') {
          const box = document.getElementById('admin-sub-content');
          if (box && !box.querySelector('input:focus, select:focus')) {
            if (CState.adminSubTab === 'schedules') renderAdminSchedules(box);
            else if (CState.adminSubTab === 'items') renderAdminItems(box);
          }
        }
      }
    });
  }

  if (document.readyState === 'complete') initConsole();
  else window.addEventListener('load', initConsole);

  return { handleLoginClick, handleLogoutClick, openScheduleDetailModal };
})();
