/**
 * 現場物料與多階製程管理系統 - 核心計算與公開檢視引擎 (v2.1 庫房雙帳＋批號級WIP版)
 * ----------------------------------------------------------------------
 * 升級項目：
 * 1. 雙帳引擎：獨立追蹤 🏬庫房帳(whStock/whLots) 與 🏭現場帳(stock/lots)，自動增強現有表格與篩選鈕。
 * 2. 批號級站間 WIP (wipLots)：精準區分同站多批號在製品與待重工池，支援多批併批雙向追溯。
 * 3. 出貨齊料評估：合併全廠現貨（庫房＋現場）進行多階損耗倒推，並拆解顯示庫房/現場分布。
 * 4. 支援料號停用(archived)過濾與使用紀錄檢核 (getItemUsage)，供主控台安全刪改料號。
 */

// ================== Firebase 設定（由 GitHub Actions 部署時自動注入） ==================
const FIREBASE_CONFIG = /*__FIREBASE_CONFIG__*/ {
  apiKey: "YOUR_API_KEY",
  authDomain: "YOUR_PROJECT.firebaseapp.com",
  databaseURL: "https://YOUR_PROJECT-default-rtdb.firebaseio.com",
  projectId: "YOUR_PROJECT",
  storageBucket: "YOUR_PROJECT.firebasestorage.app",
  messagingSenderId: "YOUR_SENDER_ID",
  appId: "YOUR_APP_ID"
} /*__END_FIREBASE_CONFIG__*/;
// ======================================================================================
// =========================================================================

window.AppState = {
  isDemoMode: false,
  db: null,
  authInstance: null,
  auth: {
    user: null,
    isAuthorized: false,
    role: 'public',
    alias: '',
    email: ''
  },
  items: {},
  boms: {},
  processes: [],
  transactions: {},
  schedules: {},
  computed: {
    stock: {},
    whStock: {},
    wip: {},
    wipLots: {},
    lots: {},
    whLots: {},
    readiness: []
  },
  whatIf: {
    addedOrders: [],
    addedStock: {},
    scrapOverrides: {}
  },
  ui: {
    activeTab: 'inventory',
    invSearch: '',
    invFilter: 'ALL',
    showArchived: false,
    viewMode: window.innerWidth <= 768 ? 'mobile' : 'desktop',
    manualModeLocked: false
  },
  consoleHooks: []
};

window.AppEngine = (function () {
  const S = window.AppState;

  function roundQty(n) {
    return Math.round((Number(n) || 0) * 10000) / 10000;
  }

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function formatDateTime(ms) {
    if (!ms) return '--';
    const d = new Date(ms);
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function todayStr(offsetDays = 0) {
    const d = new Date();
    d.setDate(d.getDate() + offsetDays);
    return d.toISOString().slice(0, 10);
  }

  function showToast(msg, type = '') {
    const box = document.getElementById('toast-container');
    if (!box) return;
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    el.textContent = msg;
    box.appendChild(el);
    setTimeout(() => el.remove(), 3500);
  }

  function cloneDeep(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  /* ==================== 1. 雙帳（庫房＋現場）與批號級 WIP 核心 ==================== */
  function computeInventoryState(itemsObj, bomsObj, txsObj) {
    const stock = {};
    const whStock = {};
    const wip = {};
    const wipLots = {};
    const lots = {};
    const whLots = {};

    Object.keys(itemsObj || {}).forEach(code => {
      const initFloor = Number(itemsObj[code].initialQty) || 0;
      const initWh = Number(itemsObj[code].whInitialQty) || 0;
      stock[code] = initFloor;
      whStock[code] = initWh;
      if (initFloor > 0) lots[`${code}||INIT`] = initFloor;
      if (initWh > 0) whLots[`${code}||WH-INIT`] = initWh;
    });

    const addStock = (code, delta) => { stock[code] = (stock[code] || 0) + delta; };
    const addWhStock = (code, delta) => { whStock[code] = (whStock[code] || 0) + delta; };
    const addWip = (key, delta) => { wip[key] = (wip[key] || 0) + delta; };
    const addWipLot = (stepKey, lotNo, delta) => {
      const k = `${stepKey}||${lotNo || 'UNASSIGNED'}`;
      wipLots[k] = (wipLots[k] || 0) + delta;
    };
    const addLot = (code, lotNo, delta) => {
      if (!lotNo) return;
      const k = `${code}||${lotNo}`;
      lots[k] = (lots[k] || 0) + delta;
    };
    const addWhLot = (code, lotNo, delta) => {
      if (!lotNo) return;
      const k = `${code}||${lotNo}`;
      whLots[k] = (whLots[k] || 0) + delta;
    };

    Object.keys(txsObj || {}).forEach(txId => {
      const tx = txsObj[txId];
      if (!tx) return;

      const effType = tx.txType === 'REVERSAL' ? tx.reversalOfType : tx.txType;
      const loc = tx.location || 'FLOOR';
      const good = Number(tx.goodQty) || 0;
      const scrap = Number(tx.scrapQty) || 0;
      const rework = Number(tx.reworkQty) || 0;
      const totalProcessed = good + scrap + rework;
      const curStepKey = `${tx.itemCode}::站${tx.stepSeq}`;
      const curReworkKey = `${tx.itemCode}::站${tx.stepSeq}(待重工)`;

      if (effType === 'INBOUND' || effType === 'ADJUST') {
        if (loc === 'WH') {
          addWhStock(tx.itemCode, good);
          addWhLot(tx.itemCode, tx.lotNo, good);
        } else {
          addStock(tx.itemCode, good);
          addLot(tx.itemCode, tx.lotNo, good);
        }
      } else if (effType === 'OUTBOUND') {
        if (loc === 'WH') {
          addWhStock(tx.itemCode, -good);
          addWhLot(tx.itemCode, tx.lotNo, -good);
        } else {
          addStock(tx.itemCode, -good);
          addLot(tx.itemCode, tx.lotNo, -good);
        }
      } else if (effType === 'TRANSFER') {
        if (tx.transferDir === 'WH_TO_FLOOR') {
          addWhStock(tx.itemCode, -good);
          addWhLot(tx.itemCode, tx.lotNo, -good);
          addStock(tx.itemCode, good);
          addLot(tx.itemCode, tx.lotNo, good);
        } else {
          addStock(tx.itemCode, -good);
          addLot(tx.itemCode, tx.lotNo, -good);
          addWhStock(tx.itemCode, good);
          addWhLot(tx.itemCode, tx.lotNo, good);
        }
      } else if (effType === 'WORKLOG') {
        const creditOutput = () => {
          if (tx.isFinalStep) {
            if (loc === 'WH') {
              addWhStock(tx.itemCode, good);
              addWhLot(tx.itemCode, tx.lotNo, good);
            } else {
              addStock(tx.itemCode, good);
              addLot(tx.itemCode, tx.lotNo, good);
            }
          } else {
            addWip(curStepKey, good);
            addWipLot(curStepKey, tx.lotNo, good);
          }
        };

        if (tx.isRework) {
          addWip(curReworkKey, -(good + scrap));
          if (Array.isArray(tx.consumedWipLots) && tx.consumedWipLots.length > 0) {
            tx.consumedWipLots.forEach(w => addWipLot(curReworkKey, w.lotNo, -(Number(w.qty) || 0)));
          } else {
            addWipLot(curReworkKey, tx.lotNo, -(good + scrap));
          }
          creditOutput();
        } else {
          if (Array.isArray(tx.consumedLots)) {
            tx.consumedLots.forEach(c => {
              const cQty = Number(c.qty) || 0;
              addStock(c.itemCode, -cQty);
              addLot(c.itemCode, c.lotNo, -cQty);
            });
          }
          if (tx.prevStepSeq) {
            const prevStepKey = `${tx.itemCode}::站${tx.prevStepSeq}`;
            addWip(prevStepKey, -totalProcessed);
            if (Array.isArray(tx.consumedWipLots) && tx.consumedWipLots.length > 0) {
              tx.consumedWipLots.forEach(w => addWipLot(prevStepKey, w.lotNo, -(Number(w.qty) || 0)));
            } else {
              addWipLot(prevStepKey, tx.lotNo, -totalProcessed);
            }
          }
          creditOutput();
          if (rework !== 0) {
            addWip(curReworkKey, rework);
            addWipLot(curReworkKey, tx.lotNo, rework);
          }
        }
      }
    });

    return { stock, whStock, wip, wipLots, lots, whLots };
  }

  /* ==================== 2. 多階倒推齊料評估（合併全廠＝庫房＋現場） ==================== */
  function deductRequirement(itemCode, needQty, pool, bomsObj, useScrap, scrapOverrides, shortages, wipUsedLog, depth) {
    if (depth > 15 || needQty <= 0.0001) return;

    const avail = Math.max(0, pool.stock[itemCode] || 0);
    const used = Math.min(avail, needQty);
    pool.stock[itemCode] = (pool.stock[itemCode] || 0) - used;
    const netNeed = roundQty(needQty - used);
    if (netNeed <= 0.0001) return;

    const bom = bomsObj[itemCode];
    if (!bom || !Array.isArray(bom.steps) || bom.steps.length === 0) {
      shortages[itemCode] = roundQty((shortages[itemCode] || 0) + netNeed);
      return;
    }

    const steps = bom.steps.slice().sort((a, b) => (a.seq || 0) - (b.seq || 0));
    let stepNeed = netNeed;

    for (let i = steps.length - 1; i >= 0; i--) {
      const st = steps[i];
      const overrideKey = `${itemCode}::${st.seq}`;
      const rawRate = (scrapOverrides && scrapOverrides[overrideKey] != null)
        ? Number(scrapOverrides[overrideKey])
        : (Number(st.scrapRate) || 0);
      const rate = Math.min(0.95, Math.max(0, rawRate));

      const inputNeeded = (useScrap && rate > 0)
        ? Math.ceil((stepNeed / (1 - rate)) - 1e-9)
        : stepNeed;

      if (Array.isArray(st.inputs)) {
        st.inputs.forEach(inp => {
          const matNeed = roundQty(inputNeeded * (Number(inp.qtyPerUnit) || 0));
          if (matNeed > 0) {
            deductRequirement(inp.itemCode, matNeed, pool, bomsObj, useScrap, scrapOverrides, shortages, wipUsedLog, depth + 1);
          }
        });
      }

      if (i > 0) {
        const prevSeq = steps[i - 1].seq;
        const wipKey = `${itemCode}::站${prevSeq}`;
        const availWip = Math.max(0, pool.wip[wipKey] || 0);
        const usedWip = Math.min(availWip, inputNeeded);
        if (usedWip > 0) {
          pool.wip[wipKey] = (pool.wip[wipKey] || 0) - usedWip;
          wipUsedLog.push(`${itemCode} 站${prevSeq} WIP×${roundQty(usedWip)}`);
        }
        stepNeed = roundQty(inputNeeded - usedWip);
        if (stepNeed <= 0.0001) break;
      }
    }
  }

  function calcMaxShippable(itemCode, maxTarget, prePool, bomsObj, scrapOverrides) {
    let lo = 0;
    let hi = Math.floor(maxTarget);
    let best = 0;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const testPool = cloneDeep(prePool);
      const testShort = {};
      deductRequirement(itemCode, mid, testPool, bomsObj, true, scrapOverrides, testShort, [], 0);
      if (Object.keys(testShort).length === 0) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best;
  }

  function evaluateSchedules(baseState, bomsObj, schedulesList, opts = {}) {
    const addedStock = opts.addedStock || {};
    const scrapOverrides = opts.scrapOverrides || {};

    // 全廠可用池 ＝ 庫房即時 ＋ 現場即時 ＋ 模擬補料
    const combinedStock = {};
    const allCodes = new Set([
      ...Object.keys(baseState.stock || {}),
      ...Object.keys(baseState.whStock || {}),
      ...Object.keys(addedStock)
    ]);
    allCodes.forEach(code => {
      combinedStock[code] = roundQty(
        (baseState.stock[code] || 0) +
        (baseState.whStock[code] || 0) +
        (Number(addedStock[code]) || 0)
      );
    });

    const initPool = {
      stock: combinedStock,
      wip: Object.assign({}, baseState.wip)
    };

    const poolWithScrap = cloneDeep(initPool);
    const poolTheo = cloneDeep(initPool);

    const openList = schedulesList
      .filter(s => s && s.status !== 'CLOSED' && (Number(s.qty) - (Number(s.shippedQty) || 0)) > 0)
      .slice()
      .sort((a, b) => {
        const dCmp = String(a.dueDate || '9999-99-99').localeCompare(String(b.dueDate || '9999-99-99'));
        if (dCmp !== 0) return dCmp;
        return (Number(a.priority) || 50) - (Number(b.priority) || 50);
      });

    return openList.map(sched => {
      const remaining = roundQty(Math.max(0, (Number(sched.qty) || 0) - (Number(sched.shippedQty) || 0)));
      const preScrapPool = cloneDeep(poolWithScrap);
      const preTotalFg = Math.max(0, roundQty(poolWithScrap.stock[sched.itemCode] || 0));
      const snapWhFg = Math.max(0, roundQty((baseState.whStock && baseState.whStock[sched.itemCode]) || 0));
      const snapFloorFg = Math.max(0, roundQty((baseState.stock && baseState.stock[sched.itemCode]) || 0));

      const scrapShortages = {};
      const theoShortages = {};
      const wipUsedLog = [];

      deductRequirement(sched.itemCode, remaining, poolWithScrap, bomsObj, true, scrapOverrides, scrapShortages, wipUsedLog, 0);
      deductRequirement(sched.itemCode, remaining, poolTheo, bomsObj, false, scrapOverrides, theoShortages, [], 0);

      const hasScrapShort = Object.keys(scrapShortages).length > 0;
      const hasTheoShort = Object.keys(theoShortages).length > 0;

      let light = 'GREEN';
      let lightText = '🟢 齊料安全（含損耗緩衝）';
      if (hasTheoShort) {
        light = 'RED';
        lightText = '🔴 明確缺料';
      } else if (hasScrapShort) {
        light = 'YELLOW';
        lightText = '🟡 理論齊料，但計入不良率有缺口風險';
      }

      const maxShippable = hasScrapShort
        ? calcMaxShippable(sched.itemCode, remaining, preScrapPool, bomsObj, scrapOverrides)
        : remaining;

      return {
        ...sched,
        remaining,
        preFgStock: preTotalFg,
        snapWhFg,
        snapFloorFg,
        light,
        lightText,
        maxShippable,
        scrapShortages,
        theoShortages,
        wipUsedLog
      };
    });
  }

  /* ==================== 3. 雙向批號追溯（含庫房調撥與跨站多批併批） ==================== */
  function traceLot(queryLot) {
    const q = String(queryLot || '').trim().toUpperCase();
    if (!q) return null;

    const activeTxs = Object.values(S.transactions || {})
      .filter(tx => tx && tx.status === 'ACTIVE' && tx.txType !== 'REVERSAL')
      .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));

    const producedBy = {};
    const consumedBy = {};
    const shippedBy = {};
    const matchedKeys = new Set();

    const pushMap = (map, key, val) => {
      if (!map[key]) map[key] = [];
      map[key].push(val);
    };

    activeTxs.forEach(tx => {
      if (tx.lotNo) {
        const key = `${tx.itemCode}||${tx.lotNo}`;
        if (String(tx.lotNo).toUpperCase().includes(q)) matchedKeys.add(key);

        if (tx.txType === 'INBOUND' || tx.txType === 'ADJUST' || tx.txType === 'WORKLOG' || tx.txType === 'TRANSFER') {
          pushMap(producedBy, key, tx);
        } else if (tx.txType === 'OUTBOUND') {
          pushMap(shippedBy, key, tx);
        }
      }
      if (Array.isArray(tx.consumedLots)) {
        tx.consumedLots.forEach(c => {
          const cKey = `${c.itemCode}||${c.lotNo}`;
          if (String(c.lotNo).toUpperCase().includes(q)) matchedKeys.add(cKey);
          pushMap(consumedBy, cKey, { tx, qty: c.qty, kind: 'MAT' });
        });
      }
      if (Array.isArray(tx.consumedWipLots)) {
        tx.consumedWipLots.forEach(w => {
          const wKey = `${tx.itemCode}||${w.lotNo}`;
          if (String(w.lotNo).toUpperCase().includes(q)) matchedKeys.add(wKey);
          if (w.lotNo && w.lotNo !== tx.lotNo) {
            pushMap(consumedBy, wKey, { tx, qty: w.qty, kind: 'WIP_MERGE' });
          }
        });
      }
    });

    [S.computed.lots, S.computed.whLots].forEach(map => {
      Object.keys(map || {}).forEach(lKey => {
        const lotNo = lKey.split('||')[1] || '';
        if (lotNo.toUpperCase().includes(q)) matchedKeys.add(lKey);
      });
    });

    Object.keys(S.computed.wipLots || {}).forEach(wlKey => {
      const [left, lotNo] = wlKey.split('||');
      const itemCode = left.split('::')[0];
      if (lotNo && lotNo.toUpperCase().includes(q)) matchedKeys.add(`${itemCode}||${lotNo}`);
    });

    if (matchedKeys.size === 0) return { query: queryLot, roots: [] };

    const getLotBalances = (key) => ({
      whRemain: roundQty((S.computed.whLots && S.computed.whLots[key]) || 0),
      floorRemain: roundQty((S.computed.lots && S.computed.lots[key]) || 0)
    });

    const buildUpstream = (key, visited) => {
      if (visited.has(key)) return { key, cycleStop: true, events: [], parents: [] };
      const nextVisited = new Set(visited);
      nextVisited.add(key);

      const events = producedBy[key] || [];
      const parents = [];
      events.forEach(tx => {
        if (Array.isArray(tx.consumedLots)) {
          tx.consumedLots.forEach(c => {
            const pKey = `${c.itemCode}||${c.lotNo}`;
            if (pKey !== key) {
              parents.push({ usedQty: c.qty, viaTx: tx, kind: 'MAT', node: buildUpstream(pKey, nextVisited) });
            }
          });
        }
        if (Array.isArray(tx.consumedWipLots)) {
          tx.consumedWipLots.forEach(w => {
            const pKey = `${tx.itemCode}||${w.lotNo}`;
            if (w.lotNo && pKey !== key) {
              parents.push({ usedQty: w.qty, viaTx: tx, kind: 'WIP_MERGE', node: buildUpstream(pKey, nextVisited) });
            }
          });
        }
      });

      const bal = getLotBalances(key);
      return {
        key,
        itemCode: key.split('||')[0],
        lotNo: key.split('||')[1],
        whRemain: bal.whRemain,
        floorRemain: bal.floorRemain,
        events,
        parents
      };
    };

    const buildDownstream = (key, visited, shippedAlerts) => {
      if (visited.has(key)) return { key, cycleStop: true, shipments: [], children: [] };
      const nextVisited = new Set(visited);
      nextVisited.add(key);

      const shipments = shippedBy[key] || [];
      shipments.forEach(tx => {
        shippedAlerts.push({
          itemCode: tx.itemCode, lotNo: tx.lotNo, qty: tx.goodQty,
          txDate: tx.txDate, txId: tx.txId, location: tx.location || 'FLOOR',
          operatorAlias: tx.operatorAlias
        });
      });

      const children = [];
      (consumedBy[key] || []).forEach(entry => {
        const outKey = `${entry.tx.itemCode}||${entry.tx.lotNo}`;
        if (outKey !== key) {
          children.push({
            consumedQty: entry.qty, viaTx: entry.tx, kind: entry.kind,
            node: buildDownstream(outKey, nextVisited, shippedAlerts)
          });
        }
      });

      const bal = getLotBalances(key);
      return {
        key,
        itemCode: key.split('||')[0],
        lotNo: key.split('||')[1],
        whRemain: bal.whRemain,
        floorRemain: bal.floorRemain,
        shipments,
        children
      };
    };

    const roots = Array.from(matchedKeys).map(key => {
      const shippedAlerts = [];
      const bal = getLotBalances(key);
      return {
        key,
        itemCode: key.split('||')[0],
        lotNo: key.split('||')[1],
        whRemain: bal.whRemain,
        floorRemain: bal.floorRemain,
        upstream: buildUpstream(key, new Set()),
        downstream: buildDownstream(key, new Set(), shippedAlerts),
        shippedAlerts
      };
    });

    return { query: queryLot, roots };
  }

  /* ==================== 4. BOM 防呆、WIP 批號查詢與料號使用檢查（供 Part 3 共用） ==================== */
  function checkBomCycle(targetOutCode, candidateSteps, bomsObj) {
    const tempBoms = Object.assign({}, bomsObj, {
      [targetOutCode]: { outCode: targetOutCode, steps: candidateSteps }
    });
    const visited = new Set();
    const stack = new Set();

    function dfs(code, path) {
      if (stack.has(code)) return [...path, code];
      if (visited.has(code)) return null;
      visited.add(code);
      stack.add(code);
      const bom = tempBoms[code];
      if (bom && Array.isArray(bom.steps)) {
        for (const st of bom.steps) {
          for (const inp of (st.inputs || [])) {
            const cycle = dfs(inp.itemCode, [...path, code]);
            if (cycle) return cycle;
          }
        }
      }
      stack.delete(code);
      return null;
    }
    return dfs(targetOutCode, []);
  }

  function getBomStepWip(itemCode) {
    const result = [];
    Object.keys(S.computed.wip || {}).forEach(wKey => {
      if (wKey.startsWith(`${itemCode}::`) && Math.abs(S.computed.wip[wKey]) > 0.0001) {
        result.push({ key: wKey, label: wKey.replace(`${itemCode}::`, ''), qty: roundQty(S.computed.wip[wKey]) });
      }
    });
    return result;
  }

  function getBomStepWipLots(itemCode, stepSeq = null, isReworkPool = false) {
    const result = [];
    const prefix = stepSeq != null
      ? `${itemCode}::站${stepSeq}${isReworkPool ? '(待重工)' : ''}||`
      : `${itemCode}::`;

    Object.keys(S.computed.wipLots || {}).sort().forEach(wlKey => {
      if (wlKey.startsWith(prefix) && Math.abs(S.computed.wipLots[wlKey]) > 0.0001) {
        const [left, lotNo] = wlKey.split('||');
        const stepLabel = left.replace(`${itemCode}::`, '');
        result.push({ key: wlKey, stepLabel, lotNo, qty: roundQty(S.computed.wipLots[wlKey]) });
      }
    });
    return result;
  }

  function getItemUsage(itemCode) {
    let txCount = 0;
    Object.values(S.transactions || {}).forEach(tx => {
      if (!tx) return;
      const usedInMat = Array.isArray(tx.consumedLots) && tx.consumedLots.some(c => c.itemCode === itemCode);
      if (tx.itemCode === itemCode || usedInMat) txCount++;
    });

    const bomRefs = [];
    Object.keys(S.boms || {}).forEach(outCode => {
      const b = S.boms[outCode];
      if (!b) return;
      const asInput = (b.steps || []).some(st => (st.inputs || []).some(inp => inp.itemCode === itemCode));
      if (outCode === itemCode || asInput) bomRefs.push(outCode);
    });

    const schedCount = Object.values(S.schedules || {}).filter(s => s && s.itemCode === itemCode).length;
    return {
      txCount,
      bomRefs,
      schedCount,
      canHardDelete: txCount === 0 && bomRefs.length === 0 && schedCount === 0
    };
  }

  /* ==================== 5. 動態升級表頭與篩選鈕（免修改 index.html） ==================== */
  function upgradeInventoryDomForDualLedger() {
    const theadRow = document.querySelector('#inv-table thead tr');
    if (theadRow) {
      theadRow.innerHTML = `
        <th>型號 / 品名</th>
        <th>類別</th>
        <th class="num">🏬 庫房帳</th>
        <th class="num">🏭 現場帳</th>
        <th class="num">📊 全廠 / 安全量</th>
        <th>狀態燈號</th>
        <th>站間 WIP（批號）</th>
        <th>🏬 庫房 &amp; 🏭 現場批號餘量</th>
      `;
    }

    const chipBox = document.getElementById('inv-type-chips');
    if (chipBox && !chipBox.dataset.upgradedDual) {
      chipBox.dataset.upgradedDual = '1';
      chipBox.innerHTML = `
        <button type="button" class="chip active" data-filter="ALL">全部雙帳</button>
        <button type="button" class="chip" data-filter="WH">🏬 只看庫房帳</button>
        <button type="button" class="chip" data-filter="FLOOR">🏭 只看現場帳</button>
        <button type="button" class="chip" data-filter="RAW">原料</button>
        <button type="button" class="chip" data-filter="SEMI">半成品</button>
        <button type="button" class="chip" data-filter="FG">成品</button>
        <button type="button" class="chip chip-danger" data-filter="ALERT">異常/低庫存</button>
        <button type="button" class="chip" data-filter="WIP">有 WIP</button>
        <button type="button" class="chip" id="btn-toggle-archived">顯示已停用</button>
      `;

      chipBox.querySelectorAll('[data-filter]').forEach(chip => {
        chip.addEventListener('click', () => {
          chipBox.querySelectorAll('[data-filter]').forEach(c => c.classList.remove('active'));
          chip.classList.add('active');
          S.ui.invFilter = chip.dataset.filter;
          renderInventoryTable();
        });
      });

      const archBtn = chipBox.querySelector('#btn-toggle-archived');
      archBtn.addEventListener('click', () => {
        S.ui.showArchived = !S.ui.showArchived;
        archBtn.classList.toggle('active', S.ui.showArchived);
        renderInventoryTable();
      });
    }
  }

  /* ==================== 6. 畫面渲染邏輯 ==================== */
  function recomputeAndRender() {
    S.computed = computeInventoryState(S.items, S.boms, S.transactions);
    S.computed.readiness = evaluateSchedules(S.computed, S.boms, Object.values(S.schedules || {}));

    renderKpis();
    renderInventoryTable();
    renderReadinessList('readiness-list', S.computed.readiness);
    renderWhatIfControls();
    renderWhatIfResults();
    renderTraceQuickChips();
    renderPublicBomViewer();

    S.consoleHooks.forEach(fn => {
      try { fn(); } catch (err) { console.error('[ConsoleHook]', err); }
    });
  }

  function renderKpis() {
    const readiness = S.computed.readiness;
    const redSched = readiness.filter(r => r.light === 'RED').length;
    const yellowSched = readiness.filter(r => r.light === 'YELLOW').length;
    const greenSched = readiness.filter(r => r.light === 'GREEN').length;

    let negStock = 0;
    let lowSafety = 0;
    let whTotalItems = 0;
    let floorTotalItems = 0;

    Object.keys(S.items).forEach(code => {
      const it = S.items[code];
      const whQty = roundQty(S.computed.whStock[code] || 0);
      const flQty = roundQty(S.computed.stock[code] || 0);
      const total = roundQty(whQty + flQty);
      const safe = Number(it.safetyStock) || 0;
      if (whQty > 0) whTotalItems++;
      if (flQty > 0) floorTotalItems++;
      if (whQty < 0 || flQty < 0) negStock++;
      else if (!it.archived && total <= safe) lowSafety++;
    });

    let totalWip = 0;
    let totalRework = 0;
    Object.keys(S.computed.wip).forEach(k => {
      const val = roundQty(S.computed.wip[k]);
      if (val > 0) {
        if (k.includes('(待重工)')) totalRework += val;
        else totalWip += val;
      }
    });

    document.getElementById('kpi-red-count').textContent = redSched + negStock;
    document.getElementById('kpi-red-desc').textContent = `缺料排程 ${redSched} 筆｜庫房/現場負帳 ${negStock} 項`;
    document.getElementById('kpi-yellow-count').textContent = yellowSched + lowSafety;
    document.getElementById('kpi-green-count').textContent = greenSched;
    document.getElementById('kpi-wip-count').textContent = roundQty(totalWip);
    document.getElementById('kpi-rework-desc').textContent = `待重工 ${roundQty(totalRework)}｜庫房有料 ${whTotalItems} 項 · 現場 ${floorTotalItems} 項`;
  }

  function getFilteredInventoryRows() {
    const kw = S.ui.invSearch.trim().toLowerCase();
    const filter = S.ui.invFilter;

    return Object.keys(S.items).sort().map(code => {
      const it = S.items[code];
      const whQty = roundQty(S.computed.whStock[code] || 0);
      const flQty = roundQty(S.computed.stock[code] || 0);
      const totalQty = roundQty(whQty + flQty);
      const safety = Number(it.safetyStock) || 0;

      const wipLotEntries = getBomStepWipLots(code);
      const whLotEntries = [];
      const flLotEntries = [];

      Object.keys(S.computed.whLots).sort().forEach(lKey => {
        if (lKey.startsWith(`${code}||`) && Math.abs(S.computed.whLots[lKey]) > 0.0001) {
          whLotEntries.push({ lotNo: lKey.split('||')[1], qty: roundQty(S.computed.whLots[lKey]) });
        }
      });
      Object.keys(S.computed.lots).sort().forEach(lKey => {
        if (lKey.startsWith(`${code}||`) && Math.abs(S.computed.lots[lKey]) > 0.0001) {
          flLotEntries.push({ lotNo: lKey.split('||')[1], qty: roundQty(S.computed.lots[lKey]) });
        }
      });

      let status = 'OK';
      if (whQty < 0 || flQty < 0) status = 'NEG';
      else if (it.archived) status = 'ARCHIVED';
      else if (totalQty <= safety) status = 'LOW';

      return { code, it, whQty, flQty, totalQty, safety, status, wipLotEntries, whLotEntries, flLotEntries };
    }).filter(row => {
      if (row.it.archived && !S.ui.showArchived && !kw) return false;

      if (filter === 'WH') {
        if (Math.abs(row.whQty) < 0.0001 && row.whLotEntries.length === 0) return false;
      } else if (filter === 'FLOOR') {
        if (Math.abs(row.flQty) < 0.0001 && row.flLotEntries.length === 0 && row.wipLotEntries.length === 0) return false;
      } else if (filter === 'RAW' || filter === 'SEMI' || filter === 'FG') {
        if (row.it.type !== filter) return false;
      } else if (filter === 'ALERT') {
        if (row.status !== 'NEG' && row.status !== 'LOW') return false;
      } else if (filter === 'WIP') {
        if (row.wipLotEntries.length === 0) return false;
      }

      if (!kw) return true;
      const hay = [
        row.code, row.it.name, row.it.note,
        ...row.whLotEntries.map(l => l.lotNo),
        ...row.flLotEntries.map(l => l.lotNo),
        ...row.wipLotEntries.map(w => w.lotNo)
      ].join(' ').toLowerCase();
      return hay.includes(kw);
    });
  }

  function renderInventoryTable() {
    const tbody = document.getElementById('inv-tbody');
    const rows = getFilteredInventoryRows();
    if (rows.length === 0) {
      tbody.innerHTML = `<tr><td colspan="8" class="empty-state">目前篩選條件無符合料號</td></tr>`;
      return;
    }

    const whHighlight = S.ui.invFilter === 'WH' ? 'background:#eff6ff;' : '';
    const flHighlight = S.ui.invFilter === 'FLOOR' ? 'background:#f0fdf4;' : '';

    tbody.innerHTML = rows.map(r => {
      const typeCls = r.it.type === 'FG' ? 'badge-fg' : (r.it.type === 'SEMI' ? 'badge-semi' : 'badge-raw');
      const lightHtml = r.status === 'NEG'
        ? `<span class="badge badge-red">🔴 負帳待補</span>`
        : (r.status === 'ARCHIVED'
          ? `<span class="badge badge-raw">⚪ 已停用</span>`
          : (r.status === 'LOW'
            ? `<span class="badge badge-yellow">🟡 低安全量</span>`
            : `<span class="badge badge-green">🟢 正常</span>`));

      const wipHtml = r.wipLotEntries.length === 0
        ? `<span class="muted">--</span>`
        : r.wipLotEntries.map(w => {
            const cls = w.stepLabel.includes('待重工') ? 'wip-pill rework' : 'wip-pill';
            return `<span class="${cls}" data-jump-lot="${escapeHtml(w.lotNo)}" style="cursor:pointer;" title="點擊追溯此批號">${escapeHtml(w.stepLabel)}[${escapeHtml(w.lotNo)}]: ${w.qty}</span>`;
          }).join('');

      const whLotsHtml = r.whLotEntries.map(l => {
        const cls = l.qty < 0 ? 'lot-pill neg' : 'lot-pill';
        return `<span class="${cls}" style="border-color:#93c5fd; background:#eff6ff;" data-jump-lot="${escapeHtml(l.lotNo)}" title="庫房批號｜點擊追溯">🏬 ${escapeHtml(l.lotNo)} (${l.qty})</span>`;
      }).join('');

      const flLotsHtml = r.flLotEntries.map(l => {
        const cls = l.qty < 0 ? 'lot-pill neg' : 'lot-pill';
        return `<span class="${cls}" data-jump-lot="${escapeHtml(l.lotNo)}" title="現場批號｜點擊追溯">🏭 ${escapeHtml(l.lotNo)} (${l.qty})</span>`;
      }).join('');

      const lotsCombined = (whLotsHtml || flLotsHtml) ? `${whLotsHtml}${flLotsHtml}` : `<span class="muted">--</span>`;
      const unit = escapeHtml(r.it.unit || '');

      return `
        <tr style="${r.it.archived ? 'opacity:0.6;' : ''}">
          <td>
            <strong>${escapeHtml(r.code)}</strong>
            ${r.it.archived ? '<span class="badge badge-raw">停用</span>' : ''}
            <div class="muted">${escapeHtml(r.it.name || '')}</div>
          </td>
          <td><span class="badge ${typeCls}">${escapeHtml(r.it.type)}</span></td>
          <td class="num" style="${whHighlight} ${r.whQty < 0 ? 'color:var(--red);' : ''}">
            <strong>${r.whQty}</strong> <span class="muted">${unit}</span>
          </td>
          <td class="num" style="${flHighlight} ${r.flQty < 0 ? 'color:var(--red);' : ''}">
            <strong>${r.flQty}</strong> <span class="muted">${unit}</span>
          </td>
          <td class="num">
            <strong>${r.totalQty}</strong> <span class="muted">/ ${r.safety}</span>
          </td>
          <td>${lightHtml}</td>
          <td>${wipHtml}</td>
          <td>${lotsCombined}</td>
        </tr>`;
    }).join('');

    tbody.querySelectorAll('[data-jump-lot]').forEach(el => {
      el.addEventListener('click', () => {
        const lot = el.getAttribute('data-jump-lot');
        document.getElementById('trace-lot-input').value = lot;
        setActiveTab('trace');
        renderTraceResult(lot);
      });
    });
  }

  function renderReadinessList(containerId, list) {
    const el = document.getElementById(containerId);
    if (!el) return;
    if (!list || list.length === 0) {
      el.innerHTML = `<div class="empty-state">目前沒有待出貨排程。</div>`;
      return;
    }

    el.innerHTML = list.map(r => {
      const itemName = (S.items[r.itemCode] && S.items[r.itemCode].name) || r.itemCode;
      const badgeCls = r.light === 'GREEN' ? 'badge-green' : (r.light === 'YELLOW' ? 'badge-yellow' : 'badge-red');
      const shortKeys = Object.keys(r.scrapShortages || {});

      let shortageHtml = '';
      if (shortKeys.length > 0) {
        const isYellow = r.light === 'YELLOW';
        const lines = shortKeys.map(code => {
          const name = (S.items[code] && S.items[code].name) || code;
          const sQty = r.scrapShortages[code];
          const tQty = r.theoShortages[code] || 0;
          return `<li><strong>${escapeHtml(code)}</strong>（${escapeHtml(name)}）：含損耗缺 <strong>${sQty}</strong>（純理論缺 ${tQty}）</li>`;
        }).join('');
        shortageHtml = `
          <div class="shortage-box ${isYellow ? 'yellow' : ''}">
            <strong>${isYellow ? '⚠️ 損耗風險提醒（理論夠料，但加計不良率緩衝尚缺）：' : '❌ 全廠底層缺料明細（已計入庫房＋現場，並預扣先出排程）：'}</strong>
            <ul style="margin:6px 0 0 18px; padding:0;">${lines}</ul>
          </div>`;
      }

      const wipHtml = r.wipUsedLog && r.wipUsedLog.length > 0
        ? `<div>⚙️ 已計入站間 WIP：${escapeHtml(r.wipUsedLog.join('、'))}</div>`
        : '';

      return `
        <div class="sched-card ${r.light} ${r.isSimulated ? 'simulated' : ''}">
          <div class="sched-head">
            <div>
              <div class="sched-title">
                <span>${r.isSimulated ? '🧪 [模擬] ' : ''}${escapeHtml(r.itemCode)} — ${escapeHtml(itemName)}</span>
                <span class="badge ${badgeCls}">${r.lightText}</span>
              </div>
              <div class="sched-meta">
                排程單號：${escapeHtml(r.schedId)} ｜ 預計出貨日：<strong>${escapeHtml(r.dueDate)}</strong> ｜ 優先序：P${r.priority || 1}
                ${r.note ? `｜備註：${escapeHtml(r.note)}` : ''}
              </div>
            </div>
            <div style="text-align:right;">
              <div class="muted">待出貨欠數</div>
              <div style="font-size:1.35rem; font-weight:800;">${r.remaining} <span class="muted" style="font-size:0.8rem;">/ 排程 ${r.qty}</span></div>
            </div>
          </div>
          <div class="sched-metrics">
            <div>📦 全廠現貨：<strong>${r.preFgStock}</strong>（🏬庫房 ${r.snapWhFg} ＋ 🏭現場 ${r.snapFloorFg}）</div>
            <div>✅ 依全廠庫存與損耗，最多可先出：<strong>${r.maxShippable}</strong></div>
            ${wipHtml}
          </div>
          ${shortageHtml}
        </div>`;
    }).join('');
  }

  /* ==================== What-if 模擬 ==================== */
  function isWhatIfActive() {
    return S.whatIf.addedOrders.length > 0 ||
      Object.keys(S.whatIf.addedStock).length > 0 ||
      Object.keys(S.whatIf.scrapOverrides).length > 0;
  }

  function renderWhatIfControls() {
    const itemCodes = Object.keys(S.items).filter(c => !S.items[c].archived).sort();
    const orderSel = document.getElementById('wf-order-item');
    const stockSel = document.getElementById('wf-stock-item');
    const scrapSel = document.getElementById('wf-scrap-target');
    const dateInput = document.getElementById('wf-order-date');
    if (dateInput && !dateInput.value) dateInput.value = todayStr(2);

    const buildOpts = (codes) => codes.map(c =>
      `<option value="${escapeHtml(c)}">${escapeHtml(c)} - ${escapeHtml(S.items[c].name || '')} (${S.items[c].type})</option>`
    ).join('');

    const fgSemiCodes = itemCodes.filter(c => S.items[c].type !== 'RAW');
    if (orderSel) {
      const prev = orderSel.value;
      orderSel.innerHTML = buildOpts(fgSemiCodes.length ? fgSemiCodes : itemCodes);
      if (prev && S.items[prev]) orderSel.value = prev;
    }
    if (stockSel) {
      const prev = stockSel.value;
      stockSel.innerHTML = buildOpts(itemCodes);
      if (prev && S.items[prev]) stockSel.value = prev;
    }
    if (scrapSel) {
      const prev = scrapSel.value;
      const opts = [];
      Object.keys(S.boms).sort().forEach(outCode => {
        (S.boms[outCode].steps || []).forEach(st => {
          const val = `${outCode}::${st.seq}`;
          const pct = roundQty((Number(st.scrapRate) || 0) * 100);
          opts.push(`<option value="${escapeHtml(val)}">${escapeHtml(outCode)} 站${st.seq} ${escapeHtml(st.processName)}（原 ${pct}%）</option>`);
        });
      });
      scrapSel.innerHTML = opts.join('') || `<option value="">尚未建立製程 BOM</option>`;
      if (prev) scrapSel.value = prev;
    }

    const orderUl = document.getElementById('wf-order-list');
    orderUl.innerHTML = S.whatIf.addedOrders.map((o, idx) => `
      <li><span>${escapeHtml(o.itemCode)} × ${o.qty}（${escapeHtml(o.dueDate)} / P${o.priority}）</span>
      <button type="button" class="btn btn-outline btn-sm" data-rm-wf-order="${idx}">移除</button></li>`).join('');
    orderUl.querySelectorAll('[data-rm-wf-order]').forEach(btn => {
      btn.addEventListener('click', () => {
        S.whatIf.addedOrders.splice(Number(btn.dataset.rmWfOrder), 1);
        renderWhatIfControls();
        renderWhatIfResults();
      });
    });

    const stockUl = document.getElementById('wf-stock-list');
    stockUl.innerHTML = Object.keys(S.whatIf.addedStock).map(code => `
      <li><span>${escapeHtml(code)} ＋ ${S.whatIf.addedStock[code]}</span>
      <button type="button" class="btn btn-outline btn-sm" data-rm-wf-stock="${escapeHtml(code)}">移除</button></li>`).join('');
    stockUl.querySelectorAll('[data-rm-wf-stock]').forEach(btn => {
      btn.addEventListener('click', () => {
        delete S.whatIf.addedStock[btn.dataset.rmWfStock];
        renderWhatIfControls();
        renderWhatIfResults();
      });
    });

    const scrapUl = document.getElementById('wf-scrap-list');
    scrapUl.innerHTML = Object.keys(S.whatIf.scrapOverrides).map(k => `
      <li><span>${escapeHtml(k.replace('::', ' 站'))} → 不良率 ${roundQty(S.whatIf.scrapOverrides[k] * 100)}%</span>
      <button type="button" class="btn btn-outline btn-sm" data-rm-wf-scrap="${escapeHtml(k)}">移除</button></li>`).join('');
    scrapUl.querySelectorAll('[data-rm-wf-scrap]').forEach(btn => {
      btn.addEventListener('click', () => {
        delete S.whatIf.scrapOverrides[btn.dataset.rmWfScrap];
        renderWhatIfControls();
        renderWhatIfResults();
      });
    });

    document.getElementById('whatif-banner').classList.toggle('hidden', !isWhatIfActive());
  }

  function renderWhatIfResults() {
    const combinedScheds = [...Object.values(S.schedules || {}), ...S.whatIf.addedOrders];
    const results = evaluateSchedules(S.computed, S.boms, combinedScheds, {
      addedStock: S.whatIf.addedStock,
      scrapOverrides: S.whatIf.scrapOverrides
    });
    renderReadinessList('whatif-result-list', results);
  }

  /* ==================== 雙向批號追溯渲染 ==================== */
  function renderTraceQuickChips() {
    const lotSet = new Set();
    Object.values(S.transactions || {}).forEach(tx => {
      if (tx && tx.status === 'ACTIVE' && tx.lotNo) lotSet.add(tx.lotNo);
    });
    [S.computed.lots, S.computed.whLots].forEach(map => {
      Object.keys(map || {}).forEach(k => {
        const lot = k.split('||')[1];
        if (lot && lot !== 'INIT' && lot !== 'WH-INIT') lotSet.add(lot);
      });
    });
    const list = Array.from(lotSet).slice(0, 20);

    document.getElementById('trace-lot-datalist').innerHTML = list.map(l => `<option value="${escapeHtml(l)}"></option>`).join('');
    const chips = document.getElementById('quick-lot-chips');
    chips.innerHTML = list.slice(0, 10).map(l => `<button type="button" class="chip" data-quick-lot="${escapeHtml(l)}">${escapeHtml(l)}</button>`).join('');
    chips.querySelectorAll('[data-quick-lot]').forEach(b => {
      b.addEventListener('click', () => {
        document.getElementById('trace-lot-input').value = b.dataset.quickLot;
        renderTraceResult(b.dataset.quickLot);
      });
    });
  }

  function describeTxEvent(ev) {
    if (ev.txType === 'TRANSFER') {
      const dir = ev.transferDir === 'WH_TO_FLOOR' ? '🏬庫房發料 ➔ 🏭現場' : '🏭現場完工 ➔ 🏬庫房';
      const ord = ev.schedId ? `［綁定訂單 ${ev.schedId}］` : (ev.orderTag ? `［${ev.orderTag}］` : (ev.transferDir === 'FLOOR_TO_WH' ? '［無訂單備庫］' : ''));
      return `${ev.txDate} [${dir}] 數量 ${ev.goodQty} ${ord}（${ev.operatorAlias}）`;
    }
    const locTag = ev.location === 'WH' ? '🏬庫房' : '🏭現場';
    const proc = ev.processName ? `｜站${ev.stepSeq} ${ev.processName}${ev.isRework ? '(重工)' : ''}` : '';
    return `${ev.txDate} [${ev.txType}·${locTag}${proc}] 良品 ${ev.goodQty}${ev.scrapQty ? ` / 報廢 ${ev.scrapQty}` : ''}（${ev.operatorAlias}）`;
  }

  function renderUpstreamTreeHtml(node) {
    if (!node) return '';
    if (node.cycleStop) return `<div class="trace-node">↻ 已追溯至關聯節點 ${escapeHtml(node.key)}</div>`;
    const evHtml = (node.events || []).map(ev => `<div class="muted">${escapeHtml(describeTxEvent(ev))}</div>`).join('')
      || `<div class="muted">來源：期初盤點或尚未有進貨登錄</div>`;

    const parentsHtml = (node.parents || []).map(p => `
      <div style="margin-left:14px;">
        <div class="muted">↖ ${p.kind === 'WIP_MERGE' ? '站間併批合併' : '耗用上游材料'}（消耗 ${p.usedQty}｜${escapeHtml(p.viaTx.txDate)} 站${p.viaTx.stepSeq || ''} ${escapeHtml(p.viaTx.processName || '')}）</div>
        ${renderUpstreamTreeHtml(p.node)}
      </div>`).join('');

    return `
      <div class="trace-node ${node.events.some(e => e.txType === 'INBOUND') ? 'inbound' : ''}">
        <strong>${escapeHtml(node.itemCode)}</strong> ｜ 批號 <code>${escapeHtml(node.lotNo)}</code>
        <span class="badge badge-blue">🏬庫房 ${node.whRemain}｜🏭現場 ${node.floorRemain}</span>
        ${evHtml}
        ${parentsHtml}
      </div>`;
  }

  function renderDownstreamTreeHtml(node) {
    if (!node) return '';
    if (node.cycleStop) return `<div class="trace-node">↻ 已追蹤至關聯節點 ${escapeHtml(node.key)}</div>`;

    const shipHtml = (node.shipments || []).map(tx => `
      <div class="trace-node shipped">
        🚨 <strong>已出貨（${tx.location === 'WH' ? '🏬庫房出' : '🏭現場出'}）</strong>：出貨日 <strong>${escapeHtml(tx.txDate)}</strong>｜數量 <strong>${tx.goodQty}</strong>｜單號 ${escapeHtml(tx.txId)}
      </div>`).join('');

    const childHtml = (node.children || []).map(ch => `
      <div style="margin-left:14px;">
        <div class="muted">↘ ${ch.kind === 'WIP_MERGE' ? '併批轉入下站' : '投入生產'}（扣用 ${ch.consumedQty}｜${escapeHtml(ch.viaTx.txDate)} 站${ch.viaTx.stepSeq || ''} ${escapeHtml(ch.viaTx.processName || '')}）</div>
        ${renderDownstreamTreeHtml(ch.node)}
      </div>`).join('');

    return `
      <div class="trace-node">
        <strong>${escapeHtml(node.itemCode)}</strong> ｜ 批號 <code>${escapeHtml(node.lotNo)}</code>
        <span class="badge badge-blue">🏬庫房 ${node.whRemain}｜🏭現場 ${node.floorRemain}</span>
        ${shipHtml}
        ${childHtml || (shipHtml ? '' : '<div class="muted">尚未進一步投入加工或出貨</div>')}
      </div>`;
  }

  function renderTraceResult(queryLot) {
    const out = document.getElementById('trace-output');
    const res = traceLot(queryLot);
    if (!res || res.roots.length === 0) {
      out.innerHTML = `<div class="empty-state">查無包含「${escapeHtml(queryLot)}」的批號紀錄。</div>`;
      return;
    }

    out.innerHTML = res.roots.map(root => {
      const alertBanner = root.shippedAlerts.length > 0
        ? `<div class="trace-alert-banner">
            🚨 流出警報：此批號（或其衍生成品）已有 <strong>${root.shippedAlerts.reduce((a, b) => a + (Number(b.qty) || 0), 0)}</strong> 單位出貨至下一端！
            <ul style="margin:6px 0 0 18px; font-weight:500;">
              ${root.shippedAlerts.map(a => `<li>出貨日 ${escapeHtml(a.txDate)}（${a.location === 'WH' ? '庫房出' : '現場出'}）｜${escapeHtml(a.itemCode)}［${escapeHtml(a.lotNo)}］× ${a.qty}（單號 ${escapeHtml(a.txId)}）</li>`).join('')}
            </ul>
          </div>`
        : `<div class="card" style="margin-bottom:12px; border-left:5px solid var(--green);">
            ✅ <strong>目前尚未流出廠外</strong>：庫房餘量 <strong>${root.whRemain}</strong> ｜ 現場餘量 <strong>${root.floorRemain}</strong>。
          </div>`;

      return `
        <div class="card" style="margin-bottom:16px;">
          <h3>批號節點：${escapeHtml(root.itemCode)} — <code>${escapeHtml(root.lotNo)}</code></h3>
          ${alertBanner}
          <div class="trace-grid">
            <div><h4>⬆️ 反向追溯（來源原料、庫房調撥與製程族譜）</h4>${renderUpstreamTreeHtml(root.upstream)}</div>
            <div><h4>⬇️ 正向追蹤（流向半成品、併批成品與出貨攔截）</h4>${renderDownstreamTreeHtml(root.downstream)}</div>
          </div>
        </div>`;
    }).join('');
  }

  /* ==================== 公開唯讀製程 BOM ==================== */
  function renderPublicBomViewer() {
    const box = document.getElementById('public-bom-viewer');
    const keys = Object.keys(S.boms || {}).sort();
    if (keys.length === 0) {
      box.innerHTML = `<div class="empty-state">尚未建立製程 BOM 配方（管理員登入主控台後可於此建立）。</div>`;
      return;
    }

    const patternLabel = { SINGLE_PROCESS: '單料多製程', DIRECT_ASSEMBLY: '多料直接組裝', MULTI_SEMI: '多製程半成品複合組裝' };

    box.innerHTML = keys.map(outCode => {
      const bom = S.boms[outCode];
      const itemName = (S.items[outCode] && S.items[outCode].name) || outCode;
      const steps = (bom.steps || []).slice().sort((a, b) => (a.seq || 0) - (b.seq || 0));
      const cumYield = steps.reduce((acc, st) => acc * (1 - (Number(st.scrapRate) || 0)), 1);

      const stepsHtml = steps.map((st, idx) => {
        const inputsHtml = (st.inputs || []).length > 0
          ? st.inputs.map(inp => `<span class="lot-pill">${escapeHtml(inp.itemCode)} × <strong>${inp.qtyPerUnit}</strong></span>`).join('')
          : `<span class="muted">（承接上一站產出，無新增耗料）</span>`;
        return `
          <div class="bom-step-box">
            <div class="bom-step-head">
              <span>站 ${st.seq}：${escapeHtml(st.processName)} ${idx > 0 ? '<span class="badge badge-blue">承接前站</span>' : ''} ${st.isOutsourced ? '<span class="badge badge-yellow">委外站</span>' : ''}</span>
              <span class="muted">不良率 ${roundQty((Number(st.scrapRate) || 0) * 100)}%</span>
            </div>
            <div style="margin-top:6px;">投入材料：${inputsHtml}</div>
          </div>`;
      }).join('');

      return `
        <div class="card">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px;">
            <div>
              <h3 style="margin:0;">${escapeHtml(outCode)} — ${escapeHtml(itemName)}</h3>
              <div class="muted">版本 v${bom.version || 1} ｜ 累積良率約 <strong>${roundQty(cumYield * 100)}%</strong></div>
            </div>
            <span class="badge badge-semi">${patternLabel[bom.pattern] || '自訂配方'}</span>
          </div>
          ${stepsHtml}
        </div>`;
    }).join('');
  }

  /* ==================== CSV 匯出（含庫房＋現場雙帳） ==================== */
  function exportStockCsv() {
    const rows = getFilteredInventoryRows();
    const header = ['型號代碼', '品名', '類別', '狀態', '庫房即時', '現場即時', '全廠合計', '單位', '安全庫存', '站間WIP批號', '庫房批號餘量', '現場批號餘量'];
    const lines = [header.join(',')];

    rows.forEach(r => {
      const wipTxt = r.wipLotEntries.map(w => `${w.stepLabel}[${w.lotNo}]:${w.qty}`).join(' | ');
      const whLotTxt = r.whLotEntries.map(l => `${l.lotNo}(${l.qty})`).join(' ; ');
      const flLotTxt = r.flLotEntries.map(l => `${l.lotNo}(${l.qty})`).join(' ; ');
      const cols = [
        r.code, r.it.name || '', r.it.type, r.it.archived ? '停用' : '啟用',
        r.whQty, r.flQty, r.totalQty, r.it.unit || '', r.safety, wipTxt, whLotTxt, flLotTxt
      ].map(v => `"${String(v).replace(/"/g, '""')}"`);
      lines.push(cols.join(','));
    });

    const blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `雙帳庫存總表_${todayStr()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('已匯出雙帳 CSV（含庫房帳與現場帳）', 'success');
  }

  function setActiveTab(tabId) {
    S.ui.activeTab = tabId;
    document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
    const target = document.getElementById(`panel-${tabId}`);
    if (target) target.classList.add('active');
    document.querySelectorAll('.nav-tab, .mnav-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.tab === tabId);
    });
  }

  function applyViewMode(mode) {
    S.ui.viewMode = mode;
    document.body.classList.toggle('mode-mobile', mode === 'mobile');
    document.body.classList.toggle('mode-desktop', mode !== 'mobile');
    const btn = document.getElementById('btn-toggle-mode');
    if (btn) btn.textContent = mode === 'mobile' ? '🖥️ 切換電腦管理版' : '📱 切換手機現場版';
  }

  function toggleViewMode() {
    S.ui.manualModeLocked = true;
    applyViewMode(S.ui.viewMode === 'mobile' ? 'desktop' : 'mobile');
  }

  /* ==================== 本機展示範例資料（含庫房雙帳與站間多批號） ==================== */
  function loadDemoData() {
    S.isDemoMode = true;
    document.getElementById('demo-banner').classList.remove('hidden');
    document.getElementById('sync-status-text').textContent = '本機展示模式（含庫房雙帳與站間多批號範例）';

    S.processes = [
      { name: '研磨', defaultOutsourced: false },
      { name: '雷雕', defaultOutsourced: false },
      { name: '清潔', defaultOutsourced: false },
      { name: '組裝', defaultOutsourced: false },
      { name: '品檢包裝', defaultOutsourced: false }
    ];

    S.items = {
      'A-RAW': { code: 'A-RAW', name: '共用金屬胚件 A', type: 'RAW', unit: '顆', initialQty: 0, whInitialQty: 20, safetyStock: 30, note: 'D 與 G 共用料' },
      'B-RAW': { code: 'B-RAW', name: '外殼組件 B', type: 'RAW', unit: '顆', initialQty: 30, whInitialQty: 50, safetyStock: 20, note: '' },
      'X-RAW': { code: 'X-RAW', name: '單料毛胚 X', type: 'RAW', unit: '顆', initialQty: 40, whInitialQty: 60, safetyStock: 20, note: '純加工直接變成品 Y' },
      'A-SEMI': { code: 'A-SEMI', name: 'A-半成品(研磨雷雕)', type: 'SEMI', unit: '顆', initialQty: 10, whInitialQty: 0, safetyStock: 15, note: '可共用、可單獨出貨' },
      'D-FG': { code: 'D-FG', name: 'D 成品(複合組裝)', type: 'FG', unit: '顆', initialQty: 0, whInitialQty: 5, safetyStock: 10, note: '每顆需 2 個 A-半 + 1 個 B' },
      'Y-FG': { code: 'Y-FG', name: 'Y 成品(單料研磨清潔)', type: 'FG', unit: '顆', initialQty: 0, whInitialQty: 0, safetyStock: 10, note: '無結合其他料件' }
    };

    S.boms = {
      'A-SEMI': {
        outCode: 'A-SEMI', pattern: 'SINGLE_PROCESS', version: 1,
        steps: [
          { seq: 10, processName: '研磨', scrapRate: 0.05, isOutsourced: false, inheritLot: true, inputs: [{ itemCode: 'A-RAW', qtyPerUnit: 1 }] },
          { seq: 20, processName: '雷雕', scrapRate: 0.02, isOutsourced: false, inheritLot: true, inputs: [] }
        ]
      },
      'D-FG': {
        outCode: 'D-FG', pattern: 'MULTI_SEMI', version: 1,
        steps: [
          { seq: 10, processName: '組裝', scrapRate: 0.03, isOutsourced: false, inheritLot: false, inputs: [{ itemCode: 'A-SEMI', qtyPerUnit: 2 }, { itemCode: 'B-RAW', qtyPerUnit: 1 }] },
          { seq: 20, processName: '品檢包裝', scrapRate: 0.01, isOutsourced: false, inheritLot: true, inputs: [] }
        ]
      },
      'Y-FG': {
        outCode: 'Y-FG', pattern: 'SINGLE_PROCESS', version: 1,
        steps: [
          { seq: 10, processName: '研磨', scrapRate: 0.05, isOutsourced: false, inheritLot: true, inputs: [{ itemCode: 'X-RAW', qtyPerUnit: 1 }] },
          { seq: 20, processName: '清潔', scrapRate: 0.02, isOutsourced: false, inheritLot: true, inputs: [] }
        ]
      }
    };

    const now = Date.now();
    S.transactions = {
      'TX-D1': { txId: 'TX-D1', txType: 'INBOUND', location: 'WH', status: 'ACTIVE', txDate: todayStr(-4), itemCode: 'A-RAW', goodQty: 100, scrapQty: 0, reworkQty: 0, lotNo: 'LOT-A01', operatorAlias: '倉管-01', createdAt: now - 500000 },
      'TX-D2': { txId: 'TX-D2', txType: 'TRANSFER', transferDir: 'WH_TO_FLOOR', location: 'FLOOR', status: 'ACTIVE', txDate: todayStr(-3), itemCode: 'A-RAW', goodQty: 60, scrapQty: 0, reworkQty: 0, lotNo: 'LOT-A01', operatorAlias: '倉管-01', createdAt: now - 400000 },
      'TX-D3': { txId: 'TX-D3', txType: 'WORKLOG', location: 'FLOOR', status: 'ACTIVE', txDate: todayStr(-2), itemCode: 'Y-FG', stepSeq: 10, prevStepSeq: null, processName: '研磨', isFinalStep: false, isRework: false, goodQty: 20, scrapQty: 1, reworkQty: 0, lotNo: 'LOT-X01', consumedLots: [{ itemCode: 'X-RAW', lotNo: 'INIT', qty: 21 }], operatorAlias: '現場-02', createdAt: now - 300000 },
      'TX-D4': { txId: 'TX-D4', txType: 'WORKLOG', location: 'FLOOR', status: 'ACTIVE', txDate: todayStr(-1), itemCode: 'Y-FG', stepSeq: 10, prevStepSeq: null, processName: '研磨', isFinalStep: false, isRework: false, goodQty: 15, scrapQty: 0, reworkQty: 0, lotNo: 'LOT-X02', consumedLots: [{ itemCode: 'X-RAW', lotNo: 'INIT', qty: 15 }], operatorAlias: '現場-02', createdAt: now - 200000 },
      'TX-D5': { txId: 'TX-D5', txType: 'TRANSFER', transferDir: 'FLOOR_TO_WH', location: 'WH', status: 'ACTIVE', txDate: todayStr(0), itemCode: 'A-SEMI', goodQty: 5, scrapQty: 0, reworkQty: 0, lotNo: 'INIT', orderTag: '無訂單備庫', operatorAlias: '現場-02', createdAt: now - 100000 }
    };

    S.schedules = {
      'SCH-01': { schedId: 'SCH-01', dueDate: todayStr(2), itemCode: 'D-FG', qty: 25, shippedQty: 0, priority: 1, status: 'OPEN', note: '急單' },
      'SCH-02': { schedId: 'SCH-02', dueDate: todayStr(4), itemCode: 'Y-FG', qty: 35, shippedQty: 0, priority: 2, status: 'OPEN', note: '研磨站現有 LOT-X01 與 LOT-X02 兩批 WIP' }
    };

    recomputeAndRender();
  }

  /* ==================== Firebase 初始化 ==================== */
  function initFirebase() {
    try {
      const cfg = (typeof FIREBASE_CONFIG !== 'undefined')
        ? FIREBASE_CONFIG
        : (typeof firebaseConfig !== 'undefined' ? firebaseConfig : null);

      const isUnconfigured = !cfg || !cfg.databaseURL || String(cfg.databaseURL).includes('YOUR_PROJECT_ID');
      if (isUnconfigured || typeof firebase === 'undefined') {
        loadDemoData();
        return;
      }

      if (!firebase.apps.length) firebase.initializeApp(cfg);
      S.db = firebase.database();
      S.authInstance = firebase.auth();

      S.db.ref('public_view').on('value', snap => {
        const val = snap.val() || {};
        S.items = val.items || {};
        S.boms = val.boms || {};
        S.processes = (val.meta && Array.isArray(val.meta.processes)) ? val.meta.processes : [];
        S.transactions = val.transactions || {};
        S.schedules = val.schedules || {};
        document.getElementById('sync-status-text').textContent = `雲端即時連線中｜最後更新 ${formatDateTime(Date.now())}`;
        recomputeAndRender();
      }, err => {
        document.getElementById('sync-status-text').textContent = 'Firebase 讀取失敗：' + err.message;
        showToast('無法讀取公開資料：' + err.message, 'error');
      });
    } catch (err) {
      console.error(err);
      showToast('Firebase 初始化失敗：' + err.message, 'error');
      loadDemoData();
    }
  }

  function bindEvents() {
    document.querySelectorAll('.nav-tab, .mnav-btn').forEach(btn => {
      btn.addEventListener('click', () => setActiveTab(btn.dataset.tab));
    });

    document.getElementById('btn-toggle-mode').addEventListener('click', toggleViewMode);
    window.addEventListener('resize', () => {
      if (!S.ui.manualModeLocked) applyViewMode(window.innerWidth <= 768 ? 'mobile' : 'desktop');
    });

    document.getElementById('inv-search').addEventListener('input', e => {
      S.ui.invSearch = e.target.value;
      renderInventoryTable();
    });
    document.getElementById('btn-export-csv').addEventListener('click', exportStockCsv);
    document.getElementById('btn-goto-whatif').addEventListener('click', () => setActiveTab('whatif'));

    document.getElementById('btn-wf-add-order').addEventListener('click', () => {
      const itemCode = document.getElementById('wf-order-item').value;
      const qty = Number(document.getElementById('wf-order-qty').value);
      const dueDate = document.getElementById('wf-order-date').value || todayStr(1);
      const priority = Number(document.getElementById('wf-order-priority').value) || 1;
      if (!itemCode || qty <= 0) return showToast('請選擇型號並輸入大於 0 的數量', 'error');
      S.whatIf.addedOrders.push({
        schedId: `SIM-${Date.now().toString().slice(-4)}`,
        itemCode, qty, shippedQty: 0, dueDate, priority, status: 'OPEN', isSimulated: true, note: '模擬插單'
      });
      renderWhatIfControls();
      renderWhatIfResults();
      showToast('已加入模擬排程', 'success');
    });

    document.getElementById('btn-wf-add-stock').addEventListener('click', () => {
      const code = document.getElementById('wf-stock-item').value;
      const qty = Number(document.getElementById('wf-stock-qty').value);
      if (!code || !qty) return showToast('請選擇料號與數量', 'error');
      S.whatIf.addedStock[code] = roundQty((S.whatIf.addedStock[code] || 0) + qty);
      renderWhatIfControls();
      renderWhatIfResults();
    });

    document.getElementById('btn-wf-add-scrap').addEventListener('click', () => {
      const target = document.getElementById('wf-scrap-target').value;
      const pct = Number(document.getElementById('wf-scrap-rate').value);
      if (!target || pct < 0 || pct >= 95) return showToast('請選擇站別並輸入 0～94.9% 不良率', 'error');
      S.whatIf.scrapOverrides[target] = pct / 100;
      renderWhatIfControls();
      renderWhatIfResults();
    });

    const resetWhatIf = () => {
      S.whatIf.addedOrders = [];
      S.whatIf.addedStock = {};
      S.whatIf.scrapOverrides = {};
      renderWhatIfControls();
      renderWhatIfResults();
      showToast('已清除全部模擬參數');
    };
    document.getElementById('btn-reset-whatif').addEventListener('click', resetWhatIf);
    document.getElementById('btn-exit-whatif').addEventListener('click', resetWhatIf);

    document.getElementById('btn-run-trace').addEventListener('click', () => renderTraceResult(document.getElementById('trace-lot-input').value));
    document.getElementById('trace-lot-input').addEventListener('keydown', e => {
      if (e.key === 'Enter') renderTraceResult(e.target.value);
    });
  }

  function registerConsoleHook(fn) {
    if (typeof fn === 'function') S.consoleHooks.push(fn);
  }

  function init() {
    applyViewMode(S.ui.viewMode);
    upgradeInventoryDomForDualLedger();
    bindEvents();
    initFirebase();
  }

  document.addEventListener('DOMContentLoaded', init);

  return {
    roundQty,
    escapeHtml,
    formatDateTime,
    todayStr,
    showToast,
    computeInventoryState,
    evaluateSchedules,
    traceLot,
    checkBomCycle,
    getBomStepWip,
    getBomStepWipLots,
    getItemUsage,
    recomputeAndRender,
    setActiveTab,
    applyViewMode,
    registerConsoleHook
  };
})();
