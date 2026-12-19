// ==UserScript==
// @name         DECA COTW 地图 · 种群分数筛选
// @namespace    cotw-kedior
// @version      3.1.0
// @updateURL    https://raw.githubusercontent.com/kedior/DECA-COTW-Map-Enhance/main/cotw-population-filter.user.js
// @downloadURL  https://raw.githubusercontent.com/kedior/DECA-COTW-Map-Enhance/main/cotw-population-filter.user.js
// @description  通过自定义 JS 筛选函数选择动物个体，支持已选个体列表、代码预设与手动刷新存档
// @match        https://mathartbang.com/deca/hp/map.html*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
  "use strict";

  // —— 基础工具 ——

  // 轻量响应式 Store：只观察顶层状态，复杂缓存和 DOM 引用留在运行时模型中。
  // 常规状态更新驱动视图；正在编辑的文本可静默同步，避免重绘打断输入法。
  function createStore(initialState, onChange) {
    const changedKeys = new Set();
    let batchDepth = 0;
    let silentDepth = 0;

    const flush = () => {
      if (batchDepth || silentDepth || changedKeys.size === 0) return;
      const keys = [...changedKeys];
      changedKeys.clear();
      onChange(state, keys);
    };

    const state = new Proxy(
      { ...initialState },
      {
        set(target, key, value) {
          if (Object.is(target[key], value)) return true;
          target[key] = value;
          changedKeys.add(key);
          flush();
          return true;
        },
      },
    );

    return {
      state,
      batch(callback) {
        batchDepth += 1;
        try {
          return callback(state);
        } finally {
          batchDepth -= 1;
          flush();
        }
      },
      // 文本输入由浏览器直接更新当前控件；静默同步 Store 可避免打断 IME 和光标。
      silent(callback) {
        silentDepth += 1;
        try {
          return callback(state);
        } finally {
          silentDepth -= 1;
          if (silentDepth === 0 && batchDepth === 0) changedKeys.clear();
        }
      },
    };
  }

  // 控制台输出统一带前缀，方便筛出本脚本的日志
  const LOG_PREFIX = "[COTW 种群分数筛选]";
  const logWarn = (message, error) =>
    console.warn(`${LOG_PREFIX} ${message}`, error);
  const logError = (message, error) =>
    console.error(`${LOG_PREFIX} ${message}`, error);

  // 仅用于增强 DECA 原有种群树；本脚本面板由 AppView(state) 模板统一渲染。
  function el(tag, className = "", text = "") {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  // 页面索引、DECA DOM 引用和文件句柄属于运行时模型，不放入 UI Store。
  let selectedSaveHandle = null;
  // 分片执行：按时间预算让出主线程，避免长任务卡住页面
  async function runBatches(items, worker, budgetMs = 8) {
    let t0 = performance.now();
    for (let i = 0; i < items.length; ++i) {
      if (worker(items[i], i) === false) return false;
      if (performance.now() - t0 > budgetMs) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        t0 = performance.now();
      }
    }
    return true;
  }

  // —— 种群树解析 ——

  // 行文本，如 "Group: 3, Max Score: 487.3 ⌊487⌋, Animal Count: 5"
  function rowText(cb) {
    let node = cb.nextSibling;
    while (node) {
      if (node.nodeType === Node.TEXT_NODE && node.textContent.trim()) {
        return node.textContent.trim();
      }
      if (node.nodeType === Node.ELEMENT_NODE && node.tagName === "UL") break;
      node = node.nextSibling;
    }
    return "";
  }

  const populationName = (cb) => {
    const text = rowText(cb);
    const i = text.indexOf(", Max Score:");
    return (i >= 0 ? text.slice(0, i) : text).trim();
  };

  const populationRows = () =>
    Array.from(
      document.querySelectorAll(
        `#pop_nav input.nav-visible[data-population-id]:not([data-spawn-area-id])`,
      ),
    );

  // 走页面自身的 click 事件，与手动点击等价
  const setChecked = (cb, want) => {
    if (cb.checked !== want) cb.click();
  };

  // —— 个体数据捕获 ——
  // 页面解析存档时个体数据算完 max 就被丢弃，这里挂钩子留存。
  // 每个个体记下 score / weight / gender（gender：1=公，2=母）。
  // group_index 按页面实际生成的地图组编号计算，跳过不会生成图层的原始群。

  const MALE = 1;
  const FEMALE = 2;
  const GENDER_SYMBOL = { [MALE]: "♂", [FEMALE]: "♀" };
  // 公母配色：蓝 = 公，粉 = 母
  const genderClass = (gender) =>
    gender === MALE ? "cotw-male" : gender === FEMALE ? "cotw-female" : "";
  const individualsByReserve = new Map(); // reserveId -> Map<key, Individual[]>
  // 两种索引键：个体表只能按「物种名 + 出生区 + 群号」建（解析存档时没有 populationId），
  // 地图命中项则自带 populationId。各自成对使用，不要混用。
  const keyOf = (...parts) => JSON.stringify(parts.map(String));
  const mapGroupKey = (populationId, spawnAreaId, groupIndex) =>
    keyOf(populationId, spawnAreaId, groupIndex);

  // 页面内部全局是 let 声明，标识符未就绪时抛 ReferenceError，统一兜底
  function resolveName(population, reserveId) {
    try {
      const rpi =
        reserve_population_info?.[reserveId]?.[population.NameHashId >>> 0];
      if (rpi?.population_name) return rpi.population_name;
      if (rpi?.population_id) {
        return population_infos?.[rpi.population_id]?.name ?? rpi.population_id;
      }
      // 页面的兜底逻辑：从出生区反推
      const reserveArea = JSON.parse(areas[reserveId] ?? "{}");
      for (const group of Object.values(population.Groups ?? {})) {
        const area = reserveArea?.[group.SpawnAreadId];
        if (area) return population_infos?.[area[1]]?.name ?? null;
      }
    } catch {
      // 页面结构变化时静默降级
    }
    return null;
  }

  let groupMappingWarningShown = false;

  function warnGroupMappingFailure(error) {
    if (groupMappingWarningShown) return;
    groupMappingWarningShown = true;
    logWarn("无法对齐页面兽群编号，相关兽群将回退到最高分筛选。", error);
  }

  function pageGroupIndices(population, reserveArea, spawnPointsByArea) {
    try {
      const groupToWarrenId = population.GroupToWarrenId;
      const nextIndexByArea = new Map();
      const pageIndexBySourceIndex = new Map();

      for (const [sourceIndex, group] of Object.entries(
        population.Groups ?? {},
      )) {
        const spawnAreaId = String(group.SpawnAreadId);
        if (!Object.prototype.hasOwnProperty.call(reserveArea, spawnAreaId))
          continue;

        let isRendered;
        if (groupToWarrenId?.length > 0) {
          const spawnPoints = spawnPointsByArea[spawnAreaId];
          const pointId = String(groupToWarrenId[sourceIndex]);
          isRendered = spawnPoints?.[pointId] !== undefined;
        } else {
          const needZoneIds = new Int32Array(group.NeedZonePathGuids ?? []);
          isRendered = [...needZoneIds].some(
            (id) =>
              id !== -1 &&
              Object.prototype.hasOwnProperty.call(reserveArea, id),
          );
        }

        if (!isRendered) continue;
        const pageIndex = nextIndexByArea.get(spawnAreaId) ?? 0;
        pageIndexBySourceIndex.set(sourceIndex, pageIndex);
        nextIndexByArea.set(spawnAreaId, pageIndex + 1);
      }
      return pageIndexBySourceIndex;
    } catch (error) {
      // 无法复现页面的图层筛选条件时，不冒险把分数关联到错误兽群。
      warnGroupMappingFailure(error);
      return null;
    }
  }

  let individualsVersion = 0;

  // 页面全局里该保护区的几何数据；拿不到时返回 null，调用方就不建个体表
  function reserveGeometry(reserveId) {
    try {
      if (typeof areas === "undefined" || !areas[reserveId]) {
        throw new Error(`Reserve geometry is unavailable for ${reserveId}`);
      }
      const reserveArea = JSON.parse(areas[reserveId]);
      if (!reserveArea || typeof reserveArea !== "object") {
        throw new Error(`Invalid reserve geometry for ${reserveId}`);
      }
      return {
        reserveArea,
        spawnPointsByArea:
          typeof area_spawn_center_points !== "undefined"
            ? (area_spawn_center_points[reserveId] ?? {})
            : {},
      };
    } catch (error) {
      warnGroupMappingFailure(error);
      return null;
    }
  }

  // 一个兽群的个体列表：分数从高到低，分数无效的丢掉
  function readIndividuals(group) {
    return (group.Animals ?? [])
      .map((animal) => ({
        score: Number(animal?.Score),
        weight: Number(animal?.Weight),
        gender: Number(animal?.Gender),
      }))
      .filter((individual) => Number.isFinite(individual.score))
      .sort((a, b) => b.score - a.score);
  }

  // 把存档里的个体按「物种名 + 出生区 + 页面群号」登记进个体表
  function collectIndividuals(table, reserveData, reserveId, geometry) {
    const { reserveArea, spawnPointsByArea } = geometry;
    const populations = Array.isArray(reserveData?.Populations)
      ? reserveData.Populations
      : [];

    for (const population of populations) {
      if (!population || typeof population !== "object") continue;
      const name = resolveName(population, reserveId);
      if (!name) continue;

      const pageIndexBySourceIndex = pageGroupIndices(
        population,
        reserveArea,
        spawnPointsByArea,
      );
      if (!pageIndexBySourceIndex) continue;

      for (const [sourceIndex, group] of Object.entries(
        population.Groups ?? {},
      )) {
        const pageIndex = pageIndexBySourceIndex.get(sourceIndex);
        if (pageIndex === undefined) continue;

        const individuals = readIndividuals(group);
        if (individuals.length) {
          table.set(
            keyOf(name, String(group.SpawnAreadId), pageIndex),
            individuals,
          );
        }
      }
    }
  }

  function captureScores(reserveData, saveName) {
    const reserveId = `r${saveName.match(/\d+/)?.[0] ?? ""}`;
    const table = new Map();
    const geometry = reserveGeometry(reserveId);
    if (geometry) collectIndividuals(table, reserveData, reserveId, geometry);

    // 覆盖空表也能清除该保护区先前缓存，避免新存档沿用旧数据。
    individualsByReserve.set(reserveId, table);
    individualsVersion += 1;
    queueRebuild();
  }

  function hookSaveParser() {
    const original = window.processSaveReserve;
    if (typeof original !== "function") return;

    window.processSaveReserve = function (saveName, reserveData) {
      const result = original.apply(this, arguments);
      try {
        captureScores(reserveData, saveName);
      } catch {
        // 捕获失败只影响个体粒度，页面自身处理不受影响
      }
      return result;
    };
  }

  const currentReserveId = () => {
    try {
      if (typeof current_reserve_id === "string" && current_reserve_id)
        return current_reserve_id;
    } catch {
      // 无页面状态时用 URL 参数
    }
    return new URLSearchParams(location.search).get("r") ?? "r0";
  };

  // —— 索引缓存：树重建时构建，预览/筛选不再反复查 DOM ——

  let groupCache = []; // [{cb, name, individuals: Individual[]|null}]
  const popNameCache = new Map();

  function nameOfGroup(cb) {
    const pid = cb.dataset.populationId;
    if (popNameCache.has(pid)) return popNameCache.get(pid);

    const row = document.querySelector(
      `#pop_nav input.nav-visible[data-population-id="${pid}"]:not([data-spawn-area-id])`,
    );
    const name = row ? populationName(row) : null;
    popNameCache.set(pid, name);
    return name;
  }

  function lookupIndividuals(name, { spawnAreaId, groupIndex }) {
    const table = individualsByReserve.get(currentReserveId());
    return table?.get(keyOf(name, spawnAreaId, groupIndex)) ?? null;
  }

  // —— 面板 ——

  const PANEL_CSS = `
        #cotw-filter-panel {
            position: fixed; top: 12px; right: 12px; z-index: 10000;
            display: flex; flex-direction: column; max-height: calc(100vh - 24px);
            background: rgba(20, 24, 28, 0.88); color: #eee;
            border-radius: 8px; font: 13px/1.5 -apple-system, "Segoe UI", "Microsoft YaHei", sans-serif;
            box-shadow: 0 2px 10px rgba(0,0,0,0.45); user-select: none;
        }
        #cotw-filter-header {
            padding: 8px 12px; cursor: move; font-weight: 600;
            display: flex; align-items: center; gap: 8px;
        }
        #cotw-filter-header > span:first-child, #cotw-filter-toggle { flex: none; }
        #cotw-header-info {
            flex: 1 1 auto; min-width: 0; text-align: right; font-weight: 400; font-size: 12px;
            color: #9fd3a4; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
        }
        #cotw-panel-columns { display: flex; position: relative; min-height: 0; }
        #cotw-filter-body {
            position: relative; width: 280px; min-width: 280px;
            box-sizing: border-box; padding: 0 12px 12px;
            margin-left: 236px; overflow-y: auto;
        }
        #cotw-filter-panel.collapsed #cotw-panel-columns { display: none; }
        /* 左栏脱离文档流：面板高度只由右栏撑开，列表再长也不会拉高面板 */
        #cotw-selected-panel {
            position: absolute; top: 0; bottom: 0; left: 0;
            display: flex; flex-direction: column; min-height: 0;
            width: 236px; box-sizing: border-box; padding: 0 8px 8px;
            border-right: 1px solid rgba(255, 255, 255, 0.14);
        }
        .cotw-selected-toolbar { display: flex; align-items: center; gap: 6px; }
        .cotw-selected-sort { display: flex; gap: 4px; margin-left: auto; }
        #cotw-selected-list { margin-top: 6px; flex: 1; min-height: 0; overflow-y: auto; }
        .cotw-sel-row {
            display: grid; grid-template-columns: auto 7em 5ch 8ch;
            align-items: center; gap: 6px; padding: 2px 0; font-size: 12px; cursor: pointer;
        }
        .cotw-sel-row input { width: auto; margin: 0; }
        .cotw-sel-name {
            display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
            overflow: hidden; overflow-wrap: break-word;
        }
        .cotw-sel-name.cotw-male { color: #4a90e2; }
        .cotw-sel-name.cotw-female { color: #e26a9a; }
        .cotw-sel-score, .cotw-sel-weight {
            text-align: left; font-variant-numeric: tabular-nums;
        }
        #cotw-selected-empty { padding: 6px 0; color: #888; font-size: 12px; }
        #cotw-filter-body label {
            display: block; margin: 8px 0 2px; font-size: 12px; color: #bbb;
        }
        #cotw-filter-body select, #cotw-filter-body input {
            width: 100%; box-sizing: border-box; padding: 5px 6px;
            border: 1px solid #555; border-radius: 4px; background: #fff; color: #222;
            font-size: 13px;
        }

        /* 统一按钮：Btn 组件输出，颜色由 primary/secondary 定，尺寸由 block/small/inline 定 */
        #cotw-filter-panel .cotw-btn {
            border: 0; border-radius: 4px; color: #fff; font-size: 13px; cursor: pointer;
        }
        #cotw-filter-panel .cotw-btn:hover { filter: brightness(1.12); }
        #cotw-filter-panel .cotw-btn:disabled { opacity: 0.5; cursor: default; filter: none; }
        .cotw-btn-primary { background: #2f8f3e; }
        .cotw-btn-secondary { background: #555f66; }
        .cotw-btn-danger { background: #b33a3a; }
        .cotw-btn-inline { width: auto; margin-top: 0; padding: 7px 10px; font-size: 12px; }
        .cotw-btn-small { width: auto; margin-top: 0; padding: 4px 8px; font-size: 12px; }
        .cotw-btn-block { width: 100%; margin-top: 12px; padding: 7px 0; }
        #cotw-selected-save-actions:not([hidden]) { display: flex; gap: 8px; margin-top: 12px; }
        #cotw-selected-save-actions .cotw-btn { flex: 1; min-width: 0; padding: 7px 0; }
        #cotw-filter-body .cotw-preset-row { display: flex; gap: 8px; margin-top: 6px; }
        #cotw-filter-body .cotw-preset-row select { flex: 1; min-width: 0; width: auto; }
        #cotw-filter-body .cotw-preset-row .cotw-btn { flex: none; }
        .cotw-section-head {
            display: flex; align-items: center; justify-content: space-between;
            margin-top: 10px; margin-bottom: 6px;
        }
        .cotw-section-head > span { font-size: 12px; color: #bbb; }
        .cotw-species-list {
            max-height: 132px; overflow-y: auto; margin-top: 4px;
            border: 1px solid #3a434a; border-radius: 6px;
        }
        .cotw-species-row {
            display: flex; justify-content: space-between; gap: 8px; width: 100%;
            box-sizing: border-box; padding: 5px 8px;
            border-bottom: 1px solid rgba(255, 255, 255, 0.08);
            color: #eee; font-size: 12px;
            user-select: text; cursor: text;
        }
        .cotw-species-row:last-child { border-bottom: 0; }
        .cotw-species-name { overflow-wrap: anywhere; }
        .cotw-species-count { flex: none; color: #9aa7b1; }
        .cotw-species-empty { padding: 6px 8px; color: #888; font-size: 12px; }
        .cotw-preset-dialog {
            position: fixed; inset: 0; z-index: 10002; box-sizing: border-box;
            display: flex; align-items: center; justify-content: center; padding: 12px;
            background: rgba(0, 0, 0, 0.6); user-select: text;
        }
        .cotw-preset-dialog[hidden] { display: none; }
        .cotw-dialog-card {
            width: min(560px, calc(100vw - 32px)); max-height: calc(100vh - 48px);
            overflow-y: auto; padding: 12px; border: 1px solid #556; border-radius: 6px;
            background: #1b2026;
        }
        #cotw-preset-code {
            width: 100%; height: 300px; min-height: 300px; box-sizing: border-box;
            margin-top: 8px; padding: 6px 8px; border: 1px solid #555; border-radius: 4px;
            background: #101417; color: #d6e2ec;
            font: 12px/1.5 ui-monospace, Menlo, Consolas, monospace; resize: vertical;
        }
        #cotw-filter-body .cotw-toggle-row {
            display: flex; align-items: center; gap: 6px; margin-top: 10px;
            font-size: 13px; color: #eee; cursor: pointer;
        }
        #cotw-filter-body .cotw-toggle-row input { width: auto; margin: 0; flex: none; }
        .cotw-dialog-title { margin-bottom: 6px; font-weight: 600; }
        .cotw-dialog-error { min-height: 1.2em; margin-top: 4px; font-size: 12px; color: #ff8f8f; }
        .cotw-dialog-actions { display: flex; gap: 8px; margin-top: 2px; }
        .cotw-dialog-actions .cotw-btn { flex: 1; margin-top: 0; padding: 7px 0; }
        .cotw-delete-card { width: min(360px, calc(100vw - 32px)); }
        .cotw-dialog-text { margin: 0 0 10px; color: #ccc; font-size: 13px; }
        #cotw-status { margin-top: 8px; font-size: 12px; color: #9fd3a4; word-break: break-all; }
        #cotw-status:empty { display: none; }
        #cotw-area-info { margin-top: 10px; padding-top: 8px; border-top: 1px solid #566; }
        #cotw-area-results { max-height: 220px; overflow-y: auto; margin-top: 4px; user-select: text; }
        .cotw-area-empty { color: #aaa; font-size: 12px; }
        .cotw-area-group { padding: 6px 0; border-bottom: 1px solid rgba(255,255,255,0.12); }
        .cotw-area-group:last-child { border-bottom: 0; }
        .cotw-area-name { font-weight: 600; color: #eee; }
        .cotw-area-meta { color: #bbb; font-size: 11px; }
        .cotw-area-scores { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 4px; }
        .cotw-area-score { padding: 1px 4px; border-radius: 3px; background: rgba(255,255,255,0.12); }
        #pop_nav ul.cotw-animals { padding-left: 20px; }
        #pop_nav ul.cotw-animals > li { font-size: 12px; color: #555; padding: 1px 0; }
        #pop_nav ul.cotw-animals > li.cotw-male { color: #4a90e2; }
        #pop_nav ul.cotw-animals > li.cotw-female { color: #e26a9a; }
        .cotw-area-score.cotw-male { color: #4a90e2; }
        .cotw-area-score.cotw-female { color: #e26a9a; }
        #pop_nav .cotw-caret { cursor: pointer; }
    `;

  let panel;
  let store;
  let state;

  const escapeHtml = (value) =>
    String(value ?? "").replace(/[&<>"']/g, (character) => {
      const entities = {
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      };
      return entities[character];
    });

  // —— 拖拽 / 折叠 ——

  const DRAG_THRESHOLD_PX = 5; // 位移小于此值算点击，用于折叠面板
  const DRAG_MIN_VISIBLE_PX = 40; // 纵向至少留出标题栏，别把面板拖出视口

  let drag = null;

  // —— 筛选代码 ——
  // 预设代码里定义 function filter(individuals, context)，逐兽群调用；
  // 返回的个体按 index 认领后加入已选列表。

  // 新建预设时弹窗里的默认代码：类型与结构定义都写在注释里，照着改条件即可。
  const DEFAULT_FILTER_CODE = `/**
 * 筛选函数：每群调用一次，返回的个体将被加入已选列表。
 *
 * @typedef {Object} Individual
 * @property {number} index 群内序号，从 0 开始，按 score 降序排列
 * @property {number} score 个体分数
 * @property {number} weight 体重（kg）
 * @property {"male"|"female"|"unknown"} gender 性别
 *
 * @typedef {Object} FilterContext
 * 页面未提供的字段：字符串为空字符串，groupIndex 为 -1，不会是 null。
 * @property {string} species 物种名（与种群树上的名称一致）
 * @property {string} populationId 种群编号
 * @property {string} spawnAreaId 出生区编号
 * @property {number} groupIndex 出生区内的群号，从 0 开始
 *
 * @param {Individual[]} individuals 本兽群的个体列表，按 score 从高到低排列
 * @param {FilterContext} context 本兽群上下文
 * @returns {Individual[]} 要选中的个体子集（可为空数组），按 index 认领
 */
function filter(individuals, context) {
  return individuals.filter((a) =>
    a.gender === "male" &&
    a.score >= 400 && a.score < 480
  );
}`;

  // 可预期的失败：消息本身就是给用户看的，reportProblem 会优先展示。
  function userError(message) {
    const error = new Error(message);
    error.userMessage = message;
    return error;
  }

  // 把预设代码文本编译成函数；代码里必须定义名为 filter 的函数。
  function compileFilter(code) {
    let factory;
    try {
      factory = new Function(`${code}\n;return filter;`);
    } catch (error) {
      throw userError(`筛选代码语法错误：${error.message}`);
    }
    let fn;
    try {
      fn = factory();
    } catch (error) {
      throw userError(`筛选代码运行出错：${error.message}`);
    }
    if (typeof fn !== "function") {
      throw userError("筛选代码里没有可用的 filter 函数");
    }
    return fn;
  }

  const API_GENDER = { [MALE]: "male", [FEMALE]: "female" };

  // 内部个体转成传给筛选函数的副本，改副本不会污染内部缓存。
  function toApiIndividuals(individuals) {
    return individuals.map((individual, index) => ({
      index,
      score: individual.score,
      weight: individual.weight,
      gender: API_GENDER[individual.gender] ?? "unknown",
    }));
  }

  function toApiContext(group) {
    const rawIndex = Number(group.cb.dataset.groupIndex);
    return {
      species: group.name ?? "",
      populationId: group.cb.dataset.populationId ?? "",
      spawnAreaId: group.cb.dataset.spawnAreaId ?? "",
      groupIndex: Number.isInteger(rawIndex) ? rawIndex : -1,
    };
  }

  // 校验返回值：必须返回数组；元素按 index 认领并去重，无效项计数忽略。
  function pickReturnedIndividuals(group, result) {
    if (!Array.isArray(result)) {
      throw userError(`filter 必须返回数组（物种：${group.name ?? "未知"}）`);
    }
    const seen = new Set();
    const picked = [];
    let invalid = 0;
    for (const item of result) {
      const index = item && typeof item === "object" ? item.index : undefined;
      if (
        !Number.isInteger(index) ||
        index < 0 ||
        index >= group.individuals.length ||
        seen.has(index)
      ) {
        invalid += 1;
        continue;
      }
      seen.add(index);
      picked.push(group.individuals[index]);
    }
    return { picked, invalid };
  }

  // 主面板不再常驻代码框，右栏宽度固定；代码只在预设弹窗里编辑。

  // —— 筛选预设 ——
  // 只存名称和代码；旧格式预设没有 code 字段，加载时自然丢弃。
  // 选中预设不自动执行，点「筛选并加入列表」时才运行它。

  const PRESET_STORAGE_KEY = "cotw-filter-presets";
  // 下拉框第一项「新建预设」的哨兵值：选中它不算选中任何预设，只负责开弹窗。
  const NEW_PRESET_VALUE = "__new_preset__";

  function normalizePreset(raw) {
    if (!raw || typeof raw !== "object") return null;
    const name = typeof raw.name === "string" ? raw.name.trim() : "";
    const code = typeof raw.code === "string" ? raw.code : "";
    if (!name || !code.trim()) return null;
    return { name, code };
  }

  // localStorage 读写统一兜底：读不到或写不进只警告，调用方按空值继续。
  function readStorage(key, warning) {
    try {
      return localStorage.getItem(key);
    } catch (error) {
      logWarn(warning, error);
      return null;
    }
  }

  function writeStorage(key, value, warning) {
    try {
      localStorage.setItem(key, value);
    } catch (error) {
      logWarn(warning, error);
    }
  }

  function loadPresets() {
    try {
      const parsed = JSON.parse(
        readStorage(PRESET_STORAGE_KEY, "无法读取保存的筛选条件") ?? "[]",
      );
      if (!Array.isArray(parsed)) return [];
      return parsed.map(normalizePreset).filter(Boolean);
    } catch (error) {
      logWarn("无法读取保存的筛选条件", error);
      return [];
    }
  }

  function persistPresets() {
    writeStorage(
      PRESET_STORAGE_KEY,
      JSON.stringify(state.presets),
      "无法保存筛选条件",
    );
  }

  // —— 狩猎压力图持续显示 ——
  // 原生 Hunting Pressure Map 每次重建种群树都会回到未勾选，
  // 这里记住用户选择，树重建后按选择重新点上原生复选框（走它自己的 click）。
  const PRESSURE_SETTING_KEY = "cotw-show-hunting-pressure";

  function loadPressureSetting() {
    return readStorage(PRESSURE_SETTING_KEY, "无法读取压力图设置") === "1";
  }

  function persistPressureSetting() {
    writeStorage(
      PRESSURE_SETTING_KEY,
      state.showHuntingPressure ? "1" : "0",
      "无法保存压力图设置",
    );
  }

  function huntingPressureCheckbox() {
    return document.querySelector(
      '#pop_nav input.nav-visible[data-hunting-pressure-map="1"]',
    );
  }

  // setChecked 走原生 click，热力图图层跟着原生逻辑开关。
  function syncHuntingPressureMap() {
    const cb = huntingPressureCheckbox();
    if (cb) setChecked(cb, state.showHuntingPressure);
  }

  function setHuntingPressureVisible(visible) {
    state.showHuntingPressure = visible;
    persistPressureSetting();
    syncHuntingPressureMap();
  }

  function selectedPreset() {
    return (
      state.presets.find((preset) => preset.name === state.presetSelection) ??
      null
    );
  }

  function refreshPresetOptions(selectName = null) {
    const previous = selectName ?? state.presetSelection;
    state.presetSelection = state.presets.some(
      (preset) => preset.name === previous,
    )
      ? previous
      : "";
  }

  // 不传 edit 是新建：空白名称加模板代码；编辑则把当前选中预设填进弹窗。
  function openPresetDialog(edit = false) {
    if (state.busy) return;
    const preset = edit ? selectedPreset() : null;
    if (edit && !preset) return;
    store.batch((nextState) => {
      nextState.presetEditingName = preset?.name ?? "";
      nextState.presetName = preset?.name ?? "";
      nextState.presetCode = preset?.code ?? DEFAULT_FILTER_CODE;
      nextState.presetError = "";
      nextState.presetDialogOpen = true;
    });
    const nameInput = panel.querySelector("#cotw-preset-name");
    nameInput?.focus();
    nameInput?.select();
  }

  function closePresetDialog() {
    store.batch((nextState) => {
      nextState.presetDialogOpen = false;
      nextState.presetEditingName = "";
      nextState.presetError = "";
    });
  }

  function confirmPresetSave() {
    const name = state.presetName.trim();
    if (!name) {
      state.presetError = "请输入预设名称";
      return;
    }
    const editingName = state.presetEditingName;
    if (
      state.presets.some(
        (preset) => preset.name === name && preset.name !== editingName,
      )
    ) {
      state.presetError = "已存在同名预设，请换一个名字";
      return;
    }
    if (!state.presetCode.trim()) {
      state.presetError = "筛选代码不能为空";
      return;
    }

    store.batch((nextState) => {
      nextState.presets = editingName
        ? nextState.presets.map((preset) =>
            preset.name === editingName
              ? { name, code: state.presetCode }
              : preset,
          )
        : [...nextState.presets, { name, code: state.presetCode }];
      nextState.presetSelection = name;
      nextState.presetDialogOpen = false;
      nextState.presetEditingName = "";
      nextState.presetError = "";
      nextState.statusText = `已保存预设「${name}」`;
    });
    persistPresets();
  }

  function requestDeletePreset() {
    if (state.busy || !state.presetSelection) return;
    state.presetDeleteConfirmOpen = true;
  }

  function closeDeletePresetDialog() {
    state.presetDeleteConfirmOpen = false;
  }

  function deleteSelectedPreset() {
    state.presetDeleteConfirmOpen = false;
    const name = state.presetSelection;
    if (!name) return;
    state.presets = state.presets.filter((preset) => preset.name !== name);
    persistPresets();
    refreshPresetOptions("");
    state.statusText = `已删除预设「${name}」`;
  }

  // —— 地图点击区域的个体信息 ——

  let selectedAreaEntries = [];
  let areaEmptyText = "";

  function formatAreaTime(hours) {
    if (!Number.isFinite(hours)) return "--:--";
    const minutes = Math.trunc(hours * 60);
    const normalized = ((minutes % 1440) + 1440) % 1440;
    return `${String(Math.trunc(normalized / 60)).padStart(2, "0")}:${String(normalized % 60).padStart(2, "0")}`;
  }

  const AREA_TYPE_NAMES = {
    feeding: "觅食区",
    drinking: "饮水区",
    resting: "休息区",
    spawn: "出生区",
    feed: "觅食区",
    drink: "饮水区",
    rest: "休息区",
  };

  const areaTypeName = (type) => AREA_TYPE_NAMES[type] ?? type ?? "种群区域";

  function areaDescriptions(feature) {
    const info = feature.properties.zone_info;
    if (
      typeof info.zone_time_begin === "number" &&
      typeof info.zone_time_end === "number"
    ) {
      return [
        `${areaTypeName(feature.properties.zone_type)} [${formatAreaTime(info.zone_time_begin)}, ${formatAreaTime(info.zone_time_end)})`,
      ];
    }
    if (Array.isArray(info.need_schedule)) {
      return info.need_schedule.filter(Array.isArray).map((schedule) => {
        const [start, end, , type] = schedule;
        return `${areaTypeName(type)} [${formatAreaTime(start)}, ${formatAreaTime(end)})`;
      });
    }
    return [areaTypeName(feature.properties.zone_type)];
  }

  // 区域特征 → 命中项；不是种群区域或字段不全的返回 null
  function zoneEntryFromFeature(feature) {
    const properties = feature?.properties;
    const info = properties?.zone_info;
    if (
      !["need_zone", "spawn_center_point"].includes(properties?.type) ||
      !info
    )
      return null;
    if (
      info.population_id == null ||
      info.spawn_area_id == null ||
      info.group_index == null
    )
      return null;
    return {
      populationId: String(info.population_id),
      populationName: info.population_name ?? "",
      spawnAreaId: String(info.spawn_area_id),
      groupIndex: String(info.group_index),
      maxScore: info.max_score,
      areas: new Set(),
    };
  }

  function groupsAtMapPoint(mapInstance, latlng) {
    const pip =
      typeof leafletPip !== "undefined" ? leafletPip : window.leafletPip;
    if (!pip?.pointInLayer)
      throw new Error("leafletPip.pointInLayer is unavailable");

    const entries = new Map();
    for (const hit of pip.pointInLayer(latlng, mapInstance)) {
      const entry = zoneEntryFromFeature(hit.feature);
      if (!entry) continue;

      const key = mapGroupKey(
        entry.populationId,
        entry.spawnAreaId,
        entry.groupIndex,
      );
      let merged = entries.get(key);
      if (!merged) {
        merged = entry;
        entries.set(key, merged);
      }
      // 同一个兽群可能压着多个区域（觅食 / 饮水 / 休息），描述要合并
      for (const description of areaDescriptions(hit.feature))
        merged.areas.add(description);
    }
    return [...entries.values()];
  }

  let groupCacheByMapKey = new Map();

  function findCachedGroup(entry) {
    const group = groupCacheByMapKey.get(
      mapGroupKey(entry.populationId, entry.spawnAreaId, entry.groupIndex),
    );
    return group?.cb.isConnected ? group : null;
  }

  // 区域命中项是纯视图组件，只依赖传入的可渲染数据。
  function renderAreaGroupBlock(entry) {
    const name =
      entry.name || entry.populationName || `物种 ${entry.populationId}`;
    const metadata = [`出生区 ${entry.spawnAreaId}`, ...entry.areas]
      .map(escapeHtml)
      .join(" · ");

    const header = `
        <div class="cotw-area-group">
          <div class="cotw-area-name">${escapeHtml(name)} · 群 ${escapeHtml(entry.groupIndex)}</div>
          <div class="cotw-area-meta">${metadata}</div>`;

    if (!entry.individuals.length) {
      const fallback = Number.isFinite(entry.maxScore)
        ? ` · 地图最高分 ${entry.maxScore.toFixed(1)}`
        : "";
      return `${header}
          <div class="cotw-area-meta">个体数据不可用${fallback}</div>
        </div>
      `;
    }

    const individuals = entry.individuals
      .map((individual) => {
        const { text, className } = individualView(individual);
        return `<span class="cotw-area-score ${className}">${escapeHtml(text)}</span>`;
      })
      .join("");

    return `${header}
        <div class="cotw-area-meta">个体（${entry.individuals.length} 只）</div>
        <div class="cotw-area-scores">${individuals}</div>
      </div>
    `;
  }

  function renderSelectedArea() {
    const entries = selectedAreaEntries.map((entry) => {
      const group = findCachedGroup(entry);
      return {
        populationId: entry.populationId,
        populationName: entry.populationName,
        name: group?.name ?? "",
        spawnAreaId: entry.spawnAreaId,
        groupIndex: entry.groupIndex,
        maxScore: entry.maxScore,
        areas: [...entry.areas],
        individuals:
          group?.individuals?.map(({ score, weight, gender }) => ({
            score,
            weight,
            gender,
          })) ?? [],
      };
    });

    store.batch((nextState) => {
      nextState.areaEntries = entries;
      nextState.areaEmptyText = areaEmptyText;
    });
  }

  // —— 个体层渲染 ——

  // 个体显示：性别符号 + 分数/体重kg，公母各用一个颜色类
  // 返回的 className 由调用方挂到元素上，别叫 genderClass——会和同名函数撞名
  function individualView(individual) {
    const symbol = GENDER_SYMBOL[individual.gender] ?? "?";
    const weight = Number.isFinite(individual.weight)
      ? `/${individual.weight.toFixed(1)}kg`
      : "";
    return {
      text: `${symbol} ${individual.score.toFixed(1)}${weight}`,
      className: genderClass(individual.gender),
    };
  }

  // 把页面的空白占位换成可点的折叠箭头，并接管它的展开 / 收起
  function bindScoresCaret(caret, li, list) {
    caret.classList.remove("nav-spacer");
    caret.classList.add("nav-caret", "cotw-caret");
    caret.classList.toggle("nav-caret-down", list.classList.contains("active"));
    if (caret.dataset.cotwScoresToggleBound) return;
    caret.dataset.cotwScoresToggleBound = "true";
    caret.addEventListener("click", () => {
      const currentList = li.querySelector(":scope > ul.cotw-animals");
      if (!currentList) return;
      const expanded = currentList.classList.toggle("active");
      caret.classList.toggle("nav-caret-down", expanded);
    });
  }

  function syncGroupIndividuals(li, individuals) {
    let list = li.querySelector(":scope > ul.cotw-animals");
    const caret = li.querySelector(
      ":scope > .nav-spacer, :scope > .cotw-caret",
    );

    if (!individuals?.length) {
      list?.remove();
      if (caret) caret.className = "nav-spacer";
      return;
    }

    if (!list) {
      list = el("ul", "nested cotw-animals");
      li.append(list);
    }
    list.replaceChildren(
      ...individuals.map((individual) => {
        const { text, className } = individualView(individual);
        return el("li", className, text);
      }),
    );

    if (caret) bindScoresCaret(caret, li, list);
  }

  // —— 已选个体列表 ——
  // 列表是「筛选并加入列表」的暂存区：只追加命中的个体，只有「清空列表」才移除行。
  // 行与兽群勾选框双向同步：取消到一只不剩就取消兽群；手动勾选兽群只回灌已有行，不新增行。

  let selectedRows = []; // [{cb, index, name, gender, score, weight, checked}]
  let suppressTreeSync = 0; // 列表写回树时，抑制「树 → 列表」回灌

  // 列表 → 树方向统一走这里，避免 setChecked 触发的 change 事件又回灌列表
  function withTreeSyncSuppressed(action) {
    suppressTreeSync += 1;
    try {
      return action();
    } finally {
      suppressTreeSync -= 1;
    }
  }

  const findRow = (cb, index) =>
    selectedRows.find((row) => row.cb === cb && row.index === index);

  // 行上标记所属兽群，便于和树上的行对应
  const groupKeyOf = (cb) =>
    `${cb.dataset.spawnAreaId ?? ""}/${cb.dataset.groupIndex ?? ""}`;

  // 把某兽群中通过 test 的个体补进列表；recheck 为真时把已存在的行重新勾上
  function appendGroupIndividuals(group, test, recheck = false) {
    const individuals = group.individuals;
    if (!individuals?.length) return 0;
    let added = 0;
    individuals.forEach((individual, index) => {
      const row = findRow(group.cb, index);
      if (row) {
        if (recheck && test(individual) && !row.checked) row.checked = true;
        return;
      }
      if (!test(individual)) return;
      selectedRows.push({
        cb: group.cb,
        index,
        name: group.name ?? "未知物种",
        gender: individual.gender,
        score: individual.score,
        weight: individual.weight,
        checked: true,
      });
      added += 1;
    });
    return added;
  }

  // 只在列表 → 树方向使用
  const setCheckedQuiet = (cb, want) =>
    withTreeSyncSuppressed(() => setChecked(cb, want));

  const sortValue = (row, key) => (key === "score" ? row.score : row.weight);

  // 主排序键之外再用另一个维度兜底；非有限值始终排在最后
  function compareRows(a, b) {
    for (const key of [
      state.sortKey,
      state.sortKey === "score" ? "weight" : "score",
    ]) {
      const av = sortValue(a, key);
      const bv = sortValue(b, key);
      const am = !Number.isFinite(av);
      const bm = !Number.isFinite(bv);
      if (am !== bm) return am ? 1 : -1;
      if (am && bm) continue;
      if (av !== bv) return state.sortDescending ? bv - av : av - bv;
    }
    return a.name.localeCompare(b.name);
  }

  // 将带树节点引用的运行时列表投影到视图状态，由 SelectedIndividualsView 渲染。
  function renderSelectedList() {
    store.batch((nextState) => {
      nextState.selectedRows = selectedRows.map((row) => ({
        groupKey: groupKeyOf(row.cb),
        name: row.name,
        gender: row.gender,
        score: row.score,
        weight: row.weight,
        checked: row.checked,
      }));
      nextState.progress = "";
    });
  }

  // 列表里取消个体：群内还有别的被勾个体就保持兽群勾选，一只不剩才取消
  function toggleRow(row, checked) {
    row.checked = checked;
    setCheckedQuiet(
      row.cb,
      selectedRows.some((item) => item.cb === row.cb && item.checked),
    );
    renderSelectedList();
  }

  // 树 → 列表：手动勾选兽群不写入新行（列表只由「筛选并加入列表」写入），
  // 但会把列表里已有的该群个体重新勾上；手动取消则把该群的行取消勾选
  function syncRowsFromGroup(cb) {
    const rows = selectedRows.filter((row) => row.cb === cb);
    if (rows.every((row) => row.checked === cb.checked)) return;
    rows.forEach((row) => {
      row.checked = cb.checked;
    });
    renderSelectedList();
  }

  function onTreeCheckboxChanged(event) {
    if (suppressTreeSync) return;
    const cb = event.target;
    if (!cb?.matches?.("input.nav-visible")) return;
    if (cb.dataset.huntingPressureMap) {
      // 在原生树里手动开关压力图时同步面板选项，别下次刷新又被拉回去。
      if (state.showHuntingPressure !== cb.checked)
        setHuntingPressureVisible(cb.checked);
      return;
    }
    syncRowsFromGroup(cb);
  }

  // 只作用于列表里已有的行，并同步回树
  function setAllRowsChecked(checked) {
    if (!selectedRows.length) return;
    selectedRows.forEach((row) => {
      row.checked = checked;
    });
    const groups = new Set(selectedRows.map((row) => row.cb));
    withTreeSyncSuppressed(() =>
      groups.forEach((cb) => setChecked(cb, checked)),
    );
    renderSelectedList();
  }

  function setSortKey(key) {
    store.batch((nextState) => {
      if (nextState.sortKey === key) {
        nextState.sortDescending = !nextState.sortDescending;
      } else {
        nextState.sortKey = key;
        nextState.sortDescending = true;
      }
    });
  }

  function clearSelectedRows() {
    selectedRows = [];
    renderSelectedList();
  }

  let rebuildToken = 0;

  async function rebuildIndex(inputs) {
    const token = ++rebuildToken;
    const version = individualsVersion;
    popNameCache.clear();
    const cache = [];
    const cacheByMapKey = new Map();

    const completed = await runBatches(inputs, (cb) => {
      if (token !== rebuildToken || version !== individualsVersion)
        return false;
      const li = cb.closest("li");
      const name = nameOfGroup(cb);
      const individuals = name ? lookupIndividuals(name, cb.dataset) : null;

      if (li) syncGroupIndividuals(li, individuals);
      const group = { cb, name, individuals: individuals ?? null };
      cache.push(group);
      const { populationId, spawnAreaId, groupIndex } = cb.dataset;
      if (populationId && spawnAreaId && groupIndex) {
        cacheByMapKey.set(
          mapGroupKey(populationId, spawnAreaId, groupIndex),
          group,
        );
      }
    });

    if (!completed || token !== rebuildToken || version !== individualsVersion)
      return false;
    groupCache = cache;
    groupCacheByMapKey = cacheByMapKey;
    return true;
  }

  // 按现有兽群缓存统计可用物种：名称与 context.species 完全一致。
  function refreshSpeciesList() {
    const byName = new Map();
    for (const group of groupCache) {
      if (!group.name) continue;
      let entry = byName.get(group.name);
      if (!entry) {
        entry = { name: group.name, groups: 0, individuals: 0 };
        byName.set(group.name, entry);
      }
      entry.groups += 1;
      entry.individuals += group.individuals?.length ?? 0;
    }
    state.speciesList = [...byName.values()].sort((a, b) =>
      a.name.localeCompare(b.name),
    );
  }

  // —— 提示 ——
  // 底部提示只在需要用户注意时出现，正常流程不占用界面

  // 出错时的统一出口：底部给用户一句人话，控制台留完整信息。
  // 带 userMessage 的错误（格式不符、组件未就绪…）消息本身就是给用户看的，优先展示
  function reportProblem(message, error, logMessage = message) {
    state.statusText = error?.userMessage ?? message;
    logError(logMessage, error);
  }

  // —— 主操作 ——

  const PROGRESS_EVERY = 16; // 每处理多少群刷新一次顶部进度

  // 展开该物种分支，方便查看勾选结果
  function expandSpeciesBranch(species) {
    const popRow = populationRows()
      .find((cb) => populationName(cb) === species)
      ?.closest("li");
    if (!popRow) return;
    popRow
      .querySelectorAll(".nav-caret")
      .forEach((caret) => caret.classList.add("nav-caret-down"));
    popRow
      .querySelectorAll("ul.nested")
      .forEach((list) => list.classList.add("active"));
  }

  async function applyFilter() {
    if (state.busy) return;
    const preset = selectedPreset();
    if (!preset) {
      state.statusText = "请先选择预设，或选「新建预设」保存一份";
      return;
    }
    let runFilter;
    try {
      runFilter = compileFilter(preset.code);
    } catch (error) {
      reportProblem("筛选代码无法运行", error, "编译筛选代码失败");
      return;
    }
    const sourceCache = groupCache;
    if (!sourceCache.length) {
      state.statusText = "无可用数据";
      return;
    }

    state.busy = true;
    const matched = []; // [{ group, picked: Set<内部个体> }]
    const matchedSpecies = new Set();
    let skipped = 0;
    let invalidReturned = 0;

    try {
      const completed = await runBatches(sourceCache, (group, index) => {
        if (groupCache !== sourceCache || !group.cb.isConnected) return false;
        if (!group.individuals?.length) {
          skipped += 1;
        } else {
          let result;
          try {
            result = runFilter(
              toApiIndividuals(group.individuals),
              toApiContext(group),
            );
          } catch (error) {
            throw userError(
              `filter 运行出错（物种：${group.name ?? "未知"}）：${error.message}`,
            );
          }
          const { picked, invalid } = pickReturnedIndividuals(group, result);
          invalidReturned += invalid;
          if (picked.length) {
            matched.push({ group, picked: new Set(picked) });
            if (group.name) matchedSpecies.add(group.name);
          }
        }
        if (index % PROGRESS_EVERY === 0)
          state.progress = `筛选中 ${index}/${sourceCache.length}`;
      });
      if (!completed) {
        state.statusText = "种群列表已更新，请重新筛选";
        return;
      }

      // 全部兽群跑完才写入，中途出错时已选列表保持原样。
      // 只追加：不取消已有勾选，也不覆盖列表里手动取消过的行。
      let added = 0;
      for (const { group, picked } of matched) {
        if (!group.cb.checked) setCheckedQuiet(group.cb, true);
        added += appendGroupIndividuals(group, (individual) =>
          picked.has(individual),
        );
      }
      matchedSpecies.forEach((species) => expandSpeciesBranch(species));

      const notes = [`筛选完成，新增 ${added} 只个体`];
      if (skipped) notes.push(`跳过 ${skipped} 群无个体数据`);
      if (invalidReturned) notes.push(`忽略 ${invalidReturned} 个无效返回项`);
      state.statusText = notes.join(" · ");
    } catch (error) {
      reportProblem("筛选失败", error, "应用筛选失败");
    } finally {
      state.busy = false;
      renderSelectedList();
    }
  }

  function clearAll() {
    if (state.busy) return;
    withTreeSyncSuppressed(() =>
      document
        .querySelectorAll(
          "#pop_nav input.nav-visible:not([data-hunting-pressure-map])",
        )
        .forEach((cb) => setChecked(cb, false)),
    );
    selectedRows = [];
    renderSelectedList();
  }

  // —— 单个存档文件选择与手动刷新 ——

  const SAVE_HANDLE_DB = "cotw-population-filter";
  const SAVE_HANDLE_STORE = "settings";
  const SAVE_HANDLE_KEY = "selected-population-file";
  const SAVE_FILE_PATTERN = /^animal_population_\d+$/;
  const SAVE_MAGIC = [0x53, 0x41, 0x56, 0x45]; // SAVE
  // SAVE 文件 = 32 字节头 + 2 字节，其后是 raw deflate 数据
  const SAVE_ZLIB_OFFSET = 34;
  // ADF 载荷前 5 字节是信封，紧跟 " FDA" 魔数；检测看 9 字节，剥离只去信封
  const ADF_ENVELOPE = [0x01, 0x01, 0x00, 0x00, 0x00];
  const ADF_MAGIC = [0x20, 0x46, 0x44, 0x41]; // " FDA"
  const ADF_SIGNATURE = [...ADF_ENVELOPE, ...ADF_MAGIC];

  let saveSelectionVersion = 0;

  function openSaveHandleDatabase() {
    return new Promise((resolve, reject) => {
      const request = window.indexedDB.open(SAVE_HANDLE_DB, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore(SAVE_HANDLE_STORE);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async function transactSaveHandle(mode, operation) {
    const db = await openSaveHandleDatabase();
    return new Promise((resolve, reject) => {
      let settled = false;
      let request;
      let transaction;
      const finish = (callback, value) => {
        if (settled) return;
        settled = true;
        db.close();
        callback(value);
      };

      try {
        transaction = db.transaction(SAVE_HANDLE_STORE, mode);
        request = operation(transaction.objectStore(SAVE_HANDLE_STORE));
        transaction.oncomplete = () => finish(resolve, request?.result);
        transaction.onerror = () =>
          finish(reject, transaction.error ?? request?.error);
        transaction.onabort = () =>
          finish(reject, transaction.error ?? request?.error);
      } catch (error) {
        finish(reject, error);
      }
    });
  }

  async function readSavedHandle() {
    return (
      (await transactSaveHandle("readonly", (store) =>
        store.get(SAVE_HANDLE_KEY),
      )) ?? null
    );
  }

  async function writeSavedHandle(handle) {
    await transactSaveHandle("readwrite", (store) =>
      store.put(handle, SAVE_HANDLE_KEY),
    );
  }

  function pageSaveMapping() {
    try {
      if (typeof save_to_reserve !== "undefined") return save_to_reserve;
    } catch {
      // 尝试页面 window 属性
    }
    return window.save_to_reserve ?? null;
  }

  // 页面只认自己注册过的存档名，返回它对应的保护区编号
  function pageReserveId(saveName) {
    const mapping = pageSaveMapping();
    return mapping && Object.prototype.hasOwnProperty.call(mapping, saveName)
      ? mapping[saveName]
      : null;
  }

  function isPageReadyForSave(saveName) {
    const reserveId = pageReserveId(saveName);
    if (!reserveId) return false;
    try {
      return (
        typeof areas !== "undefined" &&
        Boolean(areas[reserveId]) &&
        typeof reserve_population_info !== "undefined" &&
        Boolean(reserve_population_info[reserveId]) &&
        typeof area_spawn_center_points !== "undefined" &&
        Boolean(area_spawn_center_points[reserveId])
      );
    } catch {
      return false;
    }
  }

  function startsWithBytes(bytes, signature) {
    return (
      bytes.length >= signature.length &&
      signature.every((value, index) => bytes[index] === value)
    );
  }

  function parseAndApplySave(saveName, bytes) {
    if (!SAVE_FILE_PATTERN.test(saveName)) {
      throw userError("请选择 animal_population_数字 格式的单个存档文件");
    }
    if (!pageReserveId(saveName)) {
      throw userError("DECA 地图不识别这个存档文件");
    }

    let raw = bytes;
    if (startsWithBytes(raw, SAVE_MAGIC)) {
      const inflater = typeof pako !== "undefined" ? pako : window.pako;
      if (!inflater?.inflate) throw userError("DECA 解压组件尚未就绪");
      raw = inflater.inflate(raw.slice(SAVE_ZLIB_OFFSET), { windowBits: -15 });
    }
    if (startsWithBytes(raw, ADF_SIGNATURE))
      raw = raw.slice(ADF_ENVELOPE.length);
    if (!startsWithBytes(raw, ADF_MAGIC))
      throw userError("存档格式不符合 DECA 解析器预期");

    const parseAdf =
      typeof adfProcess !== "undefined" ? adfProcess : window.adfProcess;
    if (typeof parseAdf !== "function")
      throw userError("DECA ADF 解析器尚未就绪");
    const reserveData = parseAdf(raw);
    if (!reserveData) throw userError("ADF 存档解析失败");

    const processSave = window.processSaveReserve;
    if (typeof processSave !== "function")
      throw userError("DECA 存档处理函数尚未就绪");
    processSave.call(window, saveName, reserveData);
  }

  function saveFileSignature(file) {
    return `${file.lastModified}:${file.size}`;
  }

  function validateSaveHandle(handle) {
    if (!SAVE_FILE_PATTERN.test(handle.name)) {
      throw userError("请选择 animal_population_* 文件");
    }
    if (!pageReserveId(handle.name)) {
      throw userError("存档文件不匹配");
    }
  }

  async function chooseSaveFile() {
    if (state.busy) return;
    if (
      !window.isSecureContext ||
      typeof window.showOpenFilePicker !== "function"
    ) {
      state.statusText = "浏览器不支持文件选择";
      return;
    }

    try {
      const [handle] = await window.showOpenFilePicker({ multiple: false });
      if (!handle) return;
      validateSaveHandle(handle);
      selectedSaveHandle = handle;
      state.saveFileName = handle.name;
      saveSelectionVersion += 1;
      try {
        await writeSavedHandle(handle);
      } catch (error) {
        logWarn("无法保存文件选择", error);
      }
    } catch (error) {
      if (error?.name === "AbortError") return;
      reportProblem(
        error instanceof Error ? error.message : "选择失败",
        error,
        "选择存档文件失败",
      );
    }
  }

  async function refreshSelectedSave() {
    const handle = selectedSaveHandle;
    if (!handle || state.busy) return;
    if (!isPageReadyForSave(handle.name)) {
      state.statusText = "地图数据尚未就绪";
      return;
    }

    state.busy = true;
    try {
      const permission = await handle.requestPermission({ mode: "read" });
      if (permission !== "granted") {
        state.statusText = "未获得读取权限";
        return;
      }

      const file = await handle.getFile();
      const signature = saveFileSignature(file);
      const bytes = new Uint8Array(await file.arrayBuffer());
      const latestFile = await handle.getFile();
      if (saveFileSignature(latestFile) !== signature) {
        state.statusText = "存档仍在写入，请稍后刷新";
        return;
      }

      parseAndApplySave(file.name, bytes);
    } catch (error) {
      reportProblem("刷新失败", error, "手动刷新存档失败");
    } finally {
      state.busy = false;
    }
  }

  async function restoreSelectedSave() {
    if (!window.indexedDB) return;
    try {
      const version = saveSelectionVersion;
      const handle = await readSavedHandle();
      if (
        version !== saveSelectionVersion ||
        !handle ||
        !SAVE_FILE_PATTERN.test(handle.name)
      )
        return;
      selectedSaveHandle = handle;
      state.saveFileName = handle.name;
    } catch (error) {
      logWarn("无法恢复存档选择", error);
    }
  }

  const actions = Object.freeze({
    "choose-save": () => void chooseSaveFile(),
    "refresh-save": () => void refreshSelectedSave(),
    "apply-filter": () => void applyFilter(),
    "clear-all": clearAll,
    "toggle-species": () => {
      state.speciesCollapsed = !state.speciesCollapsed;
    },
    "edit-preset": () => openPresetDialog(true),
    "delete-preset": requestDeletePreset,
    "confirm-delete-preset": deleteSelectedPreset,
    "cancel-delete-preset": closeDeletePresetDialog,
    "cancel-preset": closePresetDialog,
    "confirm-preset": confirmPresetSave,
    "select-all": () => setAllRowsChecked(true),
    "select-none": () => setAllRowsChecked(false),
    "sort-score": () => setSortKey("score"),
    "sort-weight": () => setSortKey("weight"),
  });

  function handlePanelClick(event) {
    const actionElement = event.target.closest?.("[data-action]");
    if (!actionElement || !panel.contains(actionElement)) return;
    actions[actionElement.dataset.action]?.(actionElement, event);
  }

  // 弹窗文本框静默同步的字段表：选择器 -> Store 字段名。
  const TEXT_FIELD_BY_SELECTOR = {
    "[data-preset-code]": "presetCode",
    "[data-preset-name]": "presetName",
  };

  function handlePanelInput(event) {
    const input = event.target;
    // 代码与名称都静默同步：输入时不重绘，避免打断光标与输入法。
    const selector = Object.keys(TEXT_FIELD_BY_SELECTOR).find((item) =>
      input.matches?.(item),
    );
    if (!selector) return;
    const field = TEXT_FIELD_BY_SELECTOR[selector];
    store.silent((nextState) => {
      nextState[field] = input.value;
    });
  }

  function handlePanelChange(event) {
    const control = event.target;
    if (control.matches?.("[data-preset-select]")) {
      if (control.value === NEW_PRESET_VALUE) {
        openPresetDialog(false);
      } else if (state.presets.some((item) => item.name === control.value)) {
        state.presetSelection = control.value;
      }
      return;
    }

    if (control.matches?.("[data-pressure-toggle]")) {
      setHuntingPressureVisible(control.checked);
      return;
    }

    if (control.matches?.("[data-row-index]")) {
      const row = selectedRows[Number(control.dataset.rowIndex)];
      if (row) toggleRow(row, control.checked);
    }
  }

  function handlePanelKeydown(event) {
    const inPresetName = event.target.matches?.("[data-preset-name]");
    const inPresetCode = event.target.matches?.("[data-preset-code]");
    const composing = event.isComposing || event.keyCode === 229;
    if (event.key === "Escape") {
      if (state.presetDeleteConfirmOpen) {
        event.preventDefault();
        closeDeletePresetDialog();
      } else if (inPresetCode || (inPresetName && !composing)) {
        event.preventDefault();
        closePresetDialog();
      }
      return;
    }
    if (!inPresetName || composing) return;
    if (event.key === "Enter") {
      event.preventDefault();
      confirmPresetSave();
    }
  }

  function handlePanelPointerDown(event) {
    if (!event.target.closest?.("[data-drag-handle]")) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const rect = panel.getBoundingClientRect();
    drag = {
      dx: event.clientX - rect.left,
      dy: event.clientY - rect.top,
      x0: event.clientX,
      y0: event.clientY,
      w: rect.width,
      moved: false,
    };
    panel.setPointerCapture(event.pointerId);
  }

  function handlePanelPointerMove(event) {
    if (!drag) return;
    if (
      !drag.moved &&
      Math.abs(event.clientX - drag.x0) + Math.abs(event.clientY - drag.y0) <
        DRAG_THRESHOLD_PX
    )
      return;
    drag.moved = true;

    const left = Math.min(
      Math.max(0, event.clientX - drag.dx),
      window.innerWidth - drag.w,
    );
    const top = Math.min(
      Math.max(0, event.clientY - drag.dy),
      window.innerHeight - DRAG_MIN_VISIBLE_PX,
    );
    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;
    panel.style.right = "auto";
  }

  function handlePanelPointerUp(event) {
    if (drag && !drag.moved) state.collapsed = !state.collapsed;
    drag = null;
    if (panel.hasPointerCapture(event.pointerId))
      panel.releasePointerCapture(event.pointerId);
  }

  // —— 树重建（拖入存档 / 切换地图）后重建索引 ——

  const TREE_REBUILD_DELAY_MS = 150; // 页面分批重建树，等它停手再重建索引

  let rebuildTimer = null;
  function queueRebuild() {
    clearTimeout(rebuildTimer);
    rebuildTimer = setTimeout(
      () => void onTreeChanged(),
      TREE_REBUILD_DELAY_MS,
    );
  }

  // 上次处理过的树快照：输入节点与标签都没变时，
  // 跳过由自身分数列表 DOM 更新触发的重建。
  let processedTree = null; // { root, version, inputs, signatures }

  function groupInputSignature(cb) {
    const { populationId, spawnAreaId, groupIndex } = cb.dataset;
    return JSON.stringify([
      populationId ?? "",
      spawnAreaId ?? "",
      groupIndex ?? "",
      rowText(cb),
    ]);
  }

  function isSameTreeAsProcessed(root, inputs, signatures) {
    const snapshot = processedTree;
    return (
      snapshot !== null &&
      snapshot.root === root &&
      snapshot.version === individualsVersion &&
      snapshot.inputs.length === inputs.length &&
      inputs.every(
        (input, index) =>
          input === snapshot.inputs[index] &&
          signatures[index] === snapshot.signatures[index],
      )
    );
  }

  async function onTreeChanged() {
    try {
      const root = document.querySelector("#pop_nav");
      const inputs = Array.from(
        document.querySelectorAll(
          "#pop_nav input.nav-visible[data-group-index]",
        ),
      );
      const signatures = inputs.map(groupInputSignature);
      // 树可能没变但地图刚重建（如切保护区），压力图也要按面板选项补上。
      syncHuntingPressureMap();
      if (isSameTreeAsProcessed(root, inputs, signatures)) return;
      processedTree = { root, version: individualsVersion, inputs, signatures };

      const hadRows = selectedRows.length > 0;
      if (!(await rebuildIndex(inputs))) return;
      refreshSpeciesList();
      renderSelectedArea();
      // 树重建（刷新存档 / 切换保护区）后个体数据已变，列表作废
      if (hadRows) clearSelectedRows();
    } catch (error) {
      processedTree = null;
      reportProblem("种群索引更新失败", error, "更新种群索引失败");
    }
  }

  const attachedMaps = new WeakSet();

  function resolvePageMap() {
    try {
      return typeof map !== "undefined" ? map : null;
    } catch {
      return null;
    }
  }

  function attachMapClickListener() {
    const pageMap = resolvePageMap();
    if (
      !pageMap ||
      typeof pageMap.on !== "function" ||
      attachedMaps.has(pageMap)
    )
      return;
    attachedMaps.add(pageMap);

    selectedAreaEntries = [];
    areaEmptyText = "";
    renderSelectedArea();

    // 独立监听页面地图事件；不覆盖原有点击处理器或 map_info 内容。
    pageMap.on("click", (event) => {
      try {
        selectedAreaEntries = groupsAtMapPoint(pageMap, event.latlng);
        areaEmptyText = selectedAreaEntries.length
          ? ""
          : "本次点击未命中可显示的种群区域";
      } catch (error) {
        selectedAreaEntries = [];
        areaEmptyText = "区域信息读取失败；原地图信息栏仍可用";
        logError("读取地图区域失败", error);
      }
      renderSelectedArea();
    });
  }

  // 统一按钮：variant 定颜色，block 定整行占位，否则为 small/inline 尺寸。
  function Btn({
    id,
    action,
    label,
    variant = "secondary",
    size = "inline",
    block = false,
    disabled = false,
  }) {
    const classes = [
      "cotw-btn",
      variant === "primary"
        ? "cotw-btn-primary"
        : variant === "danger"
          ? "cotw-btn-danger"
          : "cotw-btn-secondary",
      block
        ? "cotw-btn-block"
        : size === "small"
          ? "cotw-btn-small"
          : "cotw-btn-inline",
    ].join(" ");
    return `<button type="button"${id ? ` id="${id}"` : ""} class="${classes}"${action ? ` data-action="${action}"` : ""}${disabled ? " disabled" : ""}>${label}</button>`;
  }

  // 弹窗外壳：固定遮罩 + 卡片，编辑与删除确认两个弹窗共用，body 是卡片内容。
  function Dialog({ id, open, cardClass = "", body }) {
    return `<div${id ? ` id="${id}"` : ""} class="cotw-preset-dialog" ${open ? "" : "hidden"}><div class="cotw-dialog-card${cardClass ? ` ${cardClass}` : ""}">${body}</div></div>`;
  }

  // 带右侧小按钮的分区标题行。
  function SectionHead({ title, buttonLabel, action, disabled = false }) {
    return `<div class="cotw-section-head"><span>${title}</span>${
      buttonLabel
        ? Btn({ action, label: buttonLabel, size: "small", disabled })
        : ""
    }</div>`;
  }

  function HeaderView(currentState) {
    const information = currentState.progress
      ? currentState.progress
      : [
          currentState.selectedRows.length
            ? `已选 ${currentState.selectedRows.filter((row) => row.checked).length} / ${currentState.selectedRows.length} 只`
            : "",
          currentState.saveFileName,
        ]
          .filter(Boolean)
          .join(" ｜ ");

    return `
      <div id="cotw-filter-header" data-drag-handle>
        <span>🦌 种群筛选</span>
        <span id="cotw-header-info">${escapeHtml(information)}</span>
        <span id="cotw-filter-toggle">${currentState.collapsed ? "+" : "−"}</span>
      </div>
    `;
  }

  function SelectedIndividualRow({ row, index }) {
    const gender = GENDER_SYMBOL[row.gender] ?? "?";
    const weight = Number.isFinite(row.weight)
      ? `${row.weight.toFixed(1)}kg`
      : "—";
    const name = `${row.name} ${gender}`;

    return `
      <label class="cotw-sel-row" data-group="${escapeHtml(row.groupKey)}">
        <input id="cotw-selected-row-${index}" type="checkbox" data-row-index="${index}" ${row.checked ? "checked" : ""}>
        <span class="cotw-sel-name ${genderClass(row.gender)}" title="${escapeHtml(name)}">${escapeHtml(name)}</span>
        <span class="cotw-sel-score">${row.score.toFixed(1)}</span>
        <span class="cotw-sel-weight">${weight}</span>
      </label>
    `;
  }

  function SelectedIndividualsView(currentState) {
    const rows = currentState.selectedRows
      .map((row, index) => ({ row, index }))
      .sort((a, b) => compareRows(a.row, b.row))
      .map(SelectedIndividualRow)
      .join("");
    const hasUnchecked = currentState.selectedRows.some((row) => !row.checked);
    const hasChecked = currentState.selectedRows.some((row) => row.checked);

    return `
      <div id="cotw-selected-panel">
        <div class="cotw-selected-toolbar">
          ${Btn({ id: "cotw-select-all", action: "select-all", label: "全选", size: "small", disabled: currentState.busy || !hasUnchecked })}
          ${Btn({ id: "cotw-select-none", action: "select-none", label: "全不选", size: "small", disabled: currentState.busy || !hasChecked })}
          <span class="cotw-selected-sort">
            ${Btn({ id: "cotw-sort-score", action: "sort-score", label: `分数${currentState.sortKey === "score" && !currentState.sortDescending ? "↑" : "↓"}`, variant: currentState.sortKey === "score" ? "primary" : "secondary", size: "small", disabled: currentState.busy })}
            ${Btn({ id: "cotw-sort-weight", action: "sort-weight", label: `体重${currentState.sortKey === "weight" && !currentState.sortDescending ? "↑" : "↓"}`, variant: currentState.sortKey === "weight" ? "primary" : "secondary", size: "small", disabled: currentState.busy })}
          </span>
        </div>
        <div id="cotw-selected-list" data-scroll-key="selected-list">${rows}</div>
        <div id="cotw-selected-empty" ${currentState.selectedRows.length ? "hidden" : ""}>还没有加入的个体</div>
      </div>
    `;
  }

  function FilterControlsView(currentState) {
    const disabled = currentState.busy ? "disabled" : "";
    // 隐藏占位项：没选预设时它当前选中。否则显示值已经是「新建预设」，
    // 再点一次同值选项不会触发 change，弹窗反而弹不出来。
    const presetOptions = [
      `<option value="" hidden ${currentState.presetSelection ? "" : "selected"}>选择预设</option>`,
      `<option value="${NEW_PRESET_VALUE}">新建预设</option>`,
      ...currentState.presets.map(
        (preset) =>
          `<option value="${escapeHtml(preset.name)}" ${preset.name === currentState.presetSelection ? "selected" : ""}>${escapeHtml(preset.name)}</option>`,
      ),
    ].join("");
    const saveControls = currentState.saveFileName
      ? `<div id="cotw-selected-save-actions">${Btn({ id: "cotw-reselect-save", action: "choose-save", label: "重新选择存档", disabled: currentState.busy })}${Btn({ id: "cotw-refresh-save", action: "refresh-save", label: "刷新存档", variant: "primary", disabled: currentState.busy })}</div>`
      : Btn({
          id: "cotw-select-save",
          action: "choose-save",
          label: "选择存档文件",
          block: true,
          disabled: currentState.busy,
        });
    const speciesRows = (currentState.speciesList ?? [])
      .map(
        (entry) => `
          <div class="cotw-species-row">
            <span class="cotw-species-name">${escapeHtml(entry.name)}</span>
            <span class="cotw-species-count">${entry.individuals ? `${entry.groups} 群 · ${entry.individuals} 只` : "无个体数据"}</span>
          </div>`,
      )
      .join("");
    return `
      <div id="cotw-filter-body" data-scroll-key="filter-body">
        ${saveControls}
        <label class="cotw-toggle-row" title="刷新存档后自动重新勾选原地图的 Hunting Pressure Map">
          <input type="checkbox" data-pressure-toggle ${currentState.showHuntingPressure ? "checked" : ""}>
          <span>持续显示狩猎压力图</span>
        </label>
        ${SectionHead({ title: "可用物种", buttonLabel: currentState.speciesCollapsed ? "展开" : "收起", action: "toggle-species", disabled: currentState.busy })}
        ${currentState.speciesCollapsed ? "" : `<div class="cotw-species-list">${speciesRows || `<div class="cotw-species-empty">暂无数据</div>`}</div>`}
        <label>筛选预设</label>
        <div class="cotw-preset-row">
          <select id="cotw-preset" data-preset-select ${disabled}>${presetOptions}</select>
          ${Btn({ id: "cotw-preset-edit", action: "edit-preset", label: "编辑", disabled: currentState.busy || !currentState.presetSelection })}
          ${Btn({ id: "cotw-preset-delete", action: "delete-preset", label: "删除", disabled: currentState.busy || !currentState.presetSelection })}
        </div>
        ${Btn({ id: "cotw-apply", action: "apply-filter", label: "筛选并加入列表", variant: "primary", block: true, disabled: currentState.busy || !currentState.presetSelection })}
        ${Btn({ id: "cotw-clear", action: "clear-all", label: "清空列表", block: true, disabled: currentState.busy })}
        <div id="cotw-status">${escapeHtml(currentState.statusText)}</div>
        ${AreaDetailsView(currentState)}
        ${Dialog({
          id: "cotw-preset-dialog",
          open: currentState.presetDialogOpen,
          body: `
            <div class="cotw-dialog-title">${currentState.presetEditingName ? "编辑筛选预设" : "新建筛选预设"}</div>
            <input id="cotw-preset-name" data-preset-name type="text" maxlength="20" placeholder="预设名称" value="${escapeHtml(currentState.presetName)}">
            <textarea id="cotw-preset-code" data-preset-code rows="14" spellcheck="false">${escapeHtml(currentState.presetCode)}</textarea>
            <div id="cotw-preset-error" class="cotw-dialog-error">${escapeHtml(currentState.presetError)}</div>
            <div class="cotw-dialog-actions">
              ${Btn({ id: "cotw-preset-cancel", action: "cancel-preset", label: "取消" })}
              ${Btn({ id: "cotw-preset-confirm", action: "confirm-preset", label: "保存", variant: "primary" })}
            </div>`,
        })}
        ${Dialog({
          id: "cotw-preset-delete-dialog",
          open: currentState.presetDeleteConfirmOpen,
          cardClass: "cotw-delete-card",
          body: `
            <div class="cotw-dialog-title">删除预设</div>
            <p class="cotw-dialog-text">确定删除预设「${escapeHtml(currentState.presetSelection)}」吗？删除后无法恢复。</p>
            <div class="cotw-dialog-actions">
              ${Btn({ id: "cotw-preset-delete-cancel", action: "cancel-delete-preset", label: "取消" })}
              ${Btn({ id: "cotw-preset-delete-confirm", action: "confirm-delete-preset", label: "删除", variant: "danger" })}
            </div>`,
        })}
      </div>
    `;
  }

  function AreaDetailsView(currentState) {
    const hasContent =
      currentState.areaEntries.length > 0 || currentState.areaEmptyText;
    const content = currentState.areaEntries.length
      ? currentState.areaEntries.map(renderAreaGroupBlock).join("")
      : currentState.areaEmptyText
        ? `<div class="cotw-area-empty">${escapeHtml(currentState.areaEmptyText)}</div>`
        : "";

    return `
      <div id="cotw-area-info" ${hasContent ? "" : "hidden"}>
        <div id="cotw-area-results" data-scroll-key="area-results">${content}</div>
      </div>
    `;
  }

  function AppView(currentState) {
    return `
      ${HeaderView(currentState)}
      <div id="cotw-panel-columns" ${currentState.collapsed ? "hidden" : ""}>
        ${SelectedIndividualsView(currentState)}
        ${FilterControlsView(currentState)}
      </div>
    `;
  }

  function render() {
    const activeElement = document.activeElement;
    const focusId = panel.contains(activeElement) ? activeElement.id : "";
    const selection =
      (activeElement instanceof HTMLInputElement ||
        activeElement instanceof HTMLTextAreaElement) &&
      typeof activeElement.selectionStart === "number"
        ? [activeElement.selectionStart, activeElement.selectionEnd]
        : null;
    const scrollPositions = new Map(
      [...panel.querySelectorAll("[data-scroll-key]")].map((element) => [
        element.dataset.scrollKey,
        element.scrollTop,
      ]),
    );

    panel.classList.toggle("collapsed", state.collapsed);
    panel.innerHTML = AppView(state);

    let nextFocus = null;
    for (const element of panel.querySelectorAll("[id], [data-scroll-key]")) {
      if (
        element.dataset.scrollKey &&
        scrollPositions.has(element.dataset.scrollKey)
      )
        element.scrollTop = scrollPositions.get(element.dataset.scrollKey);
      if (element.id === focusId) nextFocus = element;
    }

    nextFocus?.focus({ preventScroll: true });
    if (
      selection &&
      (nextFocus instanceof HTMLInputElement ||
        nextFocus instanceof HTMLTextAreaElement)
    ) {
      try {
        nextFocus.setSelectionRange(...selection);
      } catch {
        // 某些浏览器输入类型不支持 selection range
      }
    }
  }

  // 应用入口：创建根节点与 Store，绑定事件、观察页面，再启动首次解析。
  function main() {
    const style = document.createElement("style");
    style.textContent = PANEL_CSS;
    document.head.appendChild(style);

    panel = document.createElement("div");
    panel.id = "cotw-filter-panel";
    document.body.appendChild(panel);

    store = createStore(
      {
        statusText: "",
        busy: false,
        saveFileName: "",
        progress: "",
        sortKey: "score",
        sortDescending: true,
        collapsed: false,
        presets: [],
        presetSelection: "",
        presetName: "",
        presetCode: DEFAULT_FILTER_CODE,
        presetEditingName: "",
        presetDialogOpen: false,
        presetError: "",
        presetDeleteConfirmOpen: false,
        showHuntingPressure: loadPressureSetting(),
        speciesList: [],
        speciesCollapsed: true,
        selectedRows: [],
        areaEntries: [],
        areaEmptyText: "",
      },
      render,
    );
    state = store.state;

    panel.addEventListener("click", handlePanelClick);
    panel.addEventListener("input", handlePanelInput);
    panel.addEventListener("change", handlePanelChange);
    panel.addEventListener("keydown", handlePanelKeydown);
    panel.addEventListener("pointerdown", handlePanelPointerDown);
    panel.addEventListener("pointermove", handlePanelPointerMove);
    panel.addEventListener("pointerup", handlePanelPointerUp);
    panel.addEventListener("pointercancel", () => {
      drag = null;
    });

    const mapContainer = document.querySelector("#map_display");
    attachMapClickListener();
    if (mapContainer) {
      // 切换保护区时页面会重建 Leaflet map；等新地图 DOM 就绪后绑定一次。
      new MutationObserver(attachMapClickListener).observe(mapContainer, {
        childList: true,
      });
    }

    const dropzone = document.querySelector("#dropzone");
    if (dropzone) {
      new MutationObserver(queueRebuild).observe(dropzone, {
        childList: true,
        subtree: true,
      });
      // 手动点击树上的兽群勾选框时，同步到列表。
      dropzone.addEventListener("change", onTreeCheckboxChanged);
    }

    state.presets = loadPresets();
    refreshPresetOptions("");
    renderSelectedList();

    hookSaveParser();
    void onTreeChanged();
    void restoreSelectedSave();
  }

  main();
})();
