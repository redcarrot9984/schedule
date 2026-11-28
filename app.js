(function (global) {
  "use strict";

  const STATUS_OK = 1;
  const STATUS_TRY = 2;
  const STATUS_UNSURE = 3;
  const STATUS_NG = 4;

  const STATUS_META = {
    1: { key: "ok", symbol: "○", label: "大丈夫" },
    2: { key: "try", symbol: "△", label: "頑張れば" },
    3: { key: "unsure", symbol: "？", label: "わからない" },
    4: { key: "ng", symbol: "×", label: "いけない" }
  };

  const WEEKDAYS_JA = ["日", "月", "火", "水", "木", "金", "土"];
  const STORAGE_STATE_KEY = "schedule_app_state_v1";
  const STORAGE_USER_ID_KEY = "schedule_app_current_user_v1";
  const STORAGE_KNOWN_NAMES_KEY = "schedule_app_known_names_v1";
  const STATE_VERSION = 1;

  // =========================================================
  // 純粋ヘルパー関数（ブラウザ / Node 両対応）
  // =========================================================

  function pad2(num) {
    return String(num).padStart(2, "0");
  }

  /**
   * タイムゾーンによる日付ズレを防ぐため、ローカル数値から YYYY-MM-DD を生成
   */
  function formatDateKey(year, month, day) {
    return `${year}-${pad2(month)}-${pad2(day)}`;
  }

  function parseDateKey(dateKey) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateKey || ""));
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const localDate = new Date(year, month - 1, day);
    if (
      localDate.getFullYear() !== year ||
      localDate.getMonth() !== month - 1 ||
      localDate.getDate() !== day
    ) {
      return null;
    }
    return {
      year,
      month,
      day,
      weekdayIndex: localDate.getDay(),
      weekdayJa: WEEKDAYS_JA[localDate.getDay()]
    };
  }

  function formatDateLabelJa(dateKey) {
    const parts = parseDateKey(dateKey);
    if (!parts) return String(dateKey || "");
    return `${parts.month}月${parts.day}日(${parts.weekdayJa})`;
  }

  function formatFullDateLabelJa(dateKey) {
    const parts = parseDateKey(dateKey);
    if (!parts) return String(dateKey || "");
    return `${parts.year}年${parts.month}月${parts.day}日 (${parts.weekdayJa})`;
  }

  function getTodayParts() {
    const now = new Date();
    return {
      year: now.getFullYear(),
      month: now.getMonth() + 1,
      day: now.getDate(),
      key: formatDateKey(now.getFullYear(), now.getMonth() + 1, now.getDate())
    };
  }

  function createUserId() {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID().slice(0, 8);
    }
    return (
      Math.random().toString(36).slice(2, 6) +
      Date.now().toString(36).slice(-4)
    );
  }

  function normalizeStatus(value) {
    const num = Number(value);
    return num === 1 || num === 2 || num === 3 || num === 4 ? num : 0;
  }

  function normalizeDateKey(rawKey) {
    if (typeof rawKey !== "string") return null;
    const trimmed = rawKey.trim();
    if (/^\d{8}$/.test(trimmed)) {
      const formatted = `${trimmed.slice(0, 4)}-${trimmed.slice(4, 6)}-${trimmed.slice(6, 8)}`;
      return parseDateKey(formatted) ? formatted : null;
    }
    return parseDateKey(trimmed) ? trimmed : null;
  }

  function sanitizeUsers(rawUsers) {
    if (!Array.isArray(rawUsers)) return [];
    const list = [];
    for (const item of rawUsers) {
      if (!item || typeof item !== "object") continue;
      const name = typeof item.name === "string" ? item.name.trim().slice(0, 20) : "";
      if (!name) continue;
      const id =
        typeof item.id === "string" && item.id.trim()
          ? item.id.trim().slice(0, 24)
          : createUserId();
      const updatedAt = Number.isFinite(Number(item.updatedAt)) ? Number(item.updatedAt) : 0;
      const dates = {};
      if (item.dates && typeof item.dates === "object") {
        for (const [k, v] of Object.entries(item.dates)) {
          const dateKey = normalizeDateKey(k);
          const st = normalizeStatus(v);
          if (dateKey && st) {
            dates[dateKey] = st;
          }
        }
      }
      list.push({ id, name, updatedAt, dates });
    }
    return list;
  }

  function bytesToBase64Url(bytes) {
    let binary = "";
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
      const chunk = bytes.subarray(i, i + chunkSize);
      binary += String.fromCharCode.apply(null, chunk);
    }
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function base64UrlToBytes(str) {
    const base64 = str.replace(/-/g, "+").replace(/_/g, "/");
    const padLen = (4 - (base64.length % 4)) % 4;
    const padded = base64 + "=".repeat(padLen);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  }

  async function transformStreamBytes(bytes, streamInstance) {
    const writer = streamInstance.writable.getWriter();
    const writePromise = writer.write(bytes).then(() => writer.close());
    const reader = streamInstance.readable.getReader();
    const chunks = [];
    let totalLength = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        totalLength += value.length;
      }
    }
    await writePromise;
    const output = new Uint8Array(totalLength);
    let offset = 0;
    for (const chunk of chunks) {
      output.set(chunk, offset);
      offset += chunk.length;
    }
    return output;
  }

  function usersToCompactPayload(users) {
    const clean = sanitizeUsers(users);
    return [
      STATE_VERSION,
      clean.map((user) => {
        const compactDates = {};
        for (const [dateKey, st] of Object.entries(user.dates)) {
          compactDates[dateKey.replace(/-/g, "")] = st;
        }
        return [user.id, user.name, user.updatedAt, compactDates];
      })
    ];
  }

  function compactPayloadToUsers(payload) {
    if (!Array.isArray(payload) || payload.length < 2 || payload[0] !== STATE_VERSION) {
      return null;
    }
    const entries = payload[1];
    if (!Array.isArray(entries)) return null;
    const rawUsers = entries
      .filter((entry) => Array.isArray(entry) && entry.length >= 4)
      .map(([id, name, updatedAt, compactDates]) => ({
        id,
        name,
        updatedAt,
        dates: compactDates && typeof compactDates === "object" ? compactDates : {}
      }));
    return sanitizeUsers(rawUsers);
  }

  /**
   * 状態配列を URL ハッシュ文字列 ("z:..." または "j:...") にエンコード
   */
  async function encodeStateToHash(users, options) {
    const opts = options || {};
    const payload = usersToCompactPayload(users);
    const json = JSON.stringify(payload);
    const rawBytes = new TextEncoder().encode(json);

    const canCompress =
      !opts.forceUncompressed && typeof CompressionStream === "function";

    if (canCompress) {
      try {
        const compressed = await transformStreamBytes(
          rawBytes,
          new CompressionStream("deflate-raw")
        );
        return "z:" + bytesToBase64Url(compressed);
      } catch (_err) {
        // deflate-raw 非対応時は j: へフォールバック
      }
    }

    return "j:" + bytesToBase64Url(rawBytes);
  }

  /**
   * URL ハッシュ ("#z:...", "z:...", "j:...") をユーザー配列にデコード
   */
  async function decodeStateFromHash(hashOrUrl) {
    const token = extractHashToken(hashOrUrl);
    if (!token) return null;

    if (token.startsWith("z:")) {
      if (typeof DecompressionStream !== "function") {
        return null;
      }
      try {
        const compressed = base64UrlToBytes(token.slice(2));
        const rawBytes = await transformStreamBytes(
          compressed,
          new DecompressionStream("deflate-raw")
        );
        const json = new TextDecoder().decode(rawBytes);
        return compactPayloadToUsers(JSON.parse(json));
      } catch (_err) {
        return null;
      }
    }

    if (token.startsWith("j:")) {
      try {
        const rawBytes = base64UrlToBytes(token.slice(2));
        const json = new TextDecoder().decode(rawBytes);
        return compactPayloadToUsers(JSON.parse(json));
      } catch (_err) {
        return null;
      }
    }

    return null;
  }

  function extractHashToken(input) {
    if (typeof input !== "string") return "";
    const trimmed = input.trim();
    if (!trimmed) return "";

    const hashIndex = trimmed.indexOf("#");
    const candidate = hashIndex >= 0 ? trimmed.slice(hashIndex + 1).trim() : trimmed;
    if (candidate.startsWith("z:") || candidate.startsWith("j:")) {
      return candidate;
    }
    return "";
  }

  /**
   * 2つのユーザー一覧をマージする。
   * id 一致または同一名ユーザーは updatedAt が新しい方を優先しつつ日付マップを統合。
   */
  function mergeUsers(baseUsers, incomingUsers) {
    const base = sanitizeUsers(baseUsers);
    const incoming = sanitizeUsers(incomingUsers);
    const result = base.map((u) => ({
      id: u.id,
      name: u.name,
      updatedAt: u.updatedAt,
      dates: { ...u.dates }
    }));

    for (const inc of incoming) {
      let existing = result.find((u) => u.id === inc.id);
      if (!existing) {
        const normalizedName = inc.name.trim();
        existing = result.find((u) => u.name.trim() === normalizedName);
      }

      if (!existing) {
        result.push({
          id: inc.id,
          name: inc.name,
          updatedAt: inc.updatedAt,
          dates: { ...inc.dates }
        });
        continue;
      }

      const incIsNewer = (inc.updatedAt || 0) >= (existing.updatedAt || 0);
      const olderDates = incIsNewer ? existing.dates : inc.dates;
      const newerDates = incIsNewer ? inc.dates : existing.dates;

      existing.name = incIsNewer ? inc.name : existing.name;
      existing.updatedAt = Math.max(existing.updatedAt || 0, inc.updatedAt || 0);
      existing.dates = { ...olderDates, ...newerDates };
    }

    return result;
  }

  /**
   * 1人以上回答している日付を集計し、行きやすい日（上位5件）を返す。
   * 優先順位: ngCount === 0 > okCount 降順 > (okCount + tryCount) 降順 > ngCount 昇順 > 日付昇順
   */
  function computeRecommendations(users, limit) {
    const cleanUsers = sanitizeUsers(users);
    if (cleanUsers.length === 0) return [];

    const maxItems = typeof limit === "number" && limit > 0 ? limit : 5;
    const summaryMap = summarizeAllDates(cleanUsers);

    const entries = Object.values(summaryMap).filter(
      (item) => item.respondedCount > 0
    );

    entries.sort((a, b) => {
      const aNoNg = a.ngCount === 0 ? 1 : 0;
      const bNoNg = b.ngCount === 0 ? 1 : 0;
      if (aNoNg !== bNoNg) return bNoNg - aNoNg;

      if (a.okCount !== b.okCount) return b.okCount - a.okCount;

      const aPositive = a.okCount + a.tryCount;
      const bPositive = b.okCount + b.tryCount;
      if (aPositive !== bPositive) return bPositive - aPositive;

      if (a.ngCount !== b.ngCount) return a.ngCount - b.ngCount;

      return a.dateKey < b.dateKey ? -1 : a.dateKey > b.dateKey ? 1 : 0;
    });

    return entries.slice(0, maxItems);
  }

  function summarizeAllDates(users) {
    const map = {};
    const totalMembers = users.length;

    for (const user of users) {
      for (const [dateKey, st] of Object.entries(user.dates || {})) {
        if (!map[dateKey]) {
          map[dateKey] = {
            dateKey,
            okCount: 0,
            tryCount: 0,
            unsureCount: 0,
            ngCount: 0,
            respondedCount: 0,
            unansweredCount: totalMembers,
            allOk: false
          };
        }
        const entry = map[dateKey];
        if (st === STATUS_OK) entry.okCount += 1;
        else if (st === STATUS_TRY) entry.tryCount += 1;
        else if (st === STATUS_UNSURE) entry.unsureCount += 1;
        else if (st === STATUS_NG) entry.ngCount += 1;
        entry.respondedCount += 1;
      }
    }

    for (const entry of Object.values(map)) {
      entry.unansweredCount = Math.max(0, totalMembers - entry.respondedCount);
      entry.allOk = totalMembers > 0 && entry.okCount === totalMembers;
    }

    return map;
  }

  // =========================================================
  // ブラウザ UI コントローラ
  // =========================================================

  if (typeof document !== "undefined") {
    const config = (global.APP_CONFIG && typeof global.APP_CONFIG === "object")
      ? global.APP_CONFIG
      : {};
    const firebaseBaseUrl =
      typeof config.firebaseDatabaseUrl === "string"
        ? config.firebaseDatabaseUrl.trim().replace(/\/+$/, "")
        : "";
    const isFirebaseEnabled = Boolean(firebaseBaseUrl);

    const today = getTodayParts();
    const state = {
      users: [],
      currentUserId: null,
      activeTab: "input",
      selectedStamp: STATUS_OK,
      currentYear: today.year,
      currentMonth: today.month,
      highlightedUserId: null,
      activeSheetDateKey: null,
      toastTimer: null,
      syncTimer: null,
      isSyncing: false
    };

    const dom = {};

    function cacheDom() {
      dom.appTitle = document.getElementById("app-title");
      dom.syncBadge = document.getElementById("sync-badge");
      dom.userChipBtn = document.getElementById("user-chip-btn");
      dom.userAvatar = document.getElementById("user-avatar");
      dom.userChipName = document.getElementById("user-chip-name");
      dom.shareBtn = document.getElementById("share-btn");

      dom.tabInput = document.getElementById("tab-input");
      dom.tabOverview = document.getElementById("tab-overview");
      dom.participantCountPill = document.getElementById("participant-count-pill");
      dom.viewInput = document.getElementById("view-input");
      dom.viewOverview = document.getElementById("view-overview");

      dom.inputMonthLabel = document.getElementById("input-month-label");
      dom.inputPrevMonth = document.getElementById("input-prev-month");
      dom.inputNextMonth = document.getElementById("input-next-month");
      dom.inputTodayBtn = document.getElementById("input-today-btn");
      dom.inputCalendar = document.getElementById("input-calendar");

      dom.stampBtns = Array.from(document.querySelectorAll(".stamp-btn"));

      dom.overviewMemberCount = document.getElementById("overview-member-count");
      dom.clearFilterBtn = document.getElementById("clear-filter-btn");
      dom.participantChips = document.getElementById("participant-chips");
      dom.recommendationsList = document.getElementById("recommendations-list");

      dom.overviewMonthLabel = document.getElementById("overview-month-label");
      dom.overviewPrevMonth = document.getElementById("overview-prev-month");
      dom.overviewNextMonth = document.getElementById("overview-next-month");
      dom.overviewTodayBtn = document.getElementById("overview-today-btn");
      dom.overviewCalendar = document.getElementById("overview-calendar");
      dom.scheduleTableWrap = document.getElementById("schedule-table-wrap");

      dom.userModal = document.getElementById("user-modal");
      dom.userModalTitle = document.getElementById("user-modal-title");
      dom.userModalDesc = document.getElementById("user-modal-desc");
      dom.userModalClose = document.getElementById("user-modal-close");
      dom.renameSection = document.getElementById("rename-section");
      dom.renameInput = document.getElementById("rename-input");
      dom.renameSaveBtn = document.getElementById("rename-save-btn");
      dom.newUserForm = document.getElementById("new-user-form");
      dom.newUserLabel = document.getElementById("new-user-label");
      dom.userNameInput = document.getElementById("user-name-input");
      dom.userSubmitBtn = document.getElementById("user-submit-btn");
      dom.existingUsersSection = document.getElementById("existing-users-section");
      dom.existingUsersLabel = document.getElementById("existing-users-label");
      dom.existingUsersList = document.getElementById("existing-users-list");
      dom.newUserDivider = document.getElementById("new-user-divider");

      dom.dateSheet = document.getElementById("date-sheet");
      dom.dateSheetTitle = document.getElementById("date-sheet-title");
      dom.dateSheetClose = document.getElementById("date-sheet-close");
      dom.quickEditWho = document.getElementById("quick-edit-who");
      dom.sheetQuickBtns = Array.from(document.querySelectorAll("[data-sheet-stamp]"));
      dom.dateSheetGroups = document.getElementById("date-sheet-groups");

      dom.shareModal = document.getElementById("share-modal");
      dom.shareModalClose = document.getElementById("share-modal-close");
      dom.shareModeDesc = document.getElementById("share-mode-desc");
      dom.copyLinkBtn = document.getElementById("copy-link-btn");
      dom.nativeShareBtn = document.getElementById("native-share-btn");
      dom.shareUrlPreview = document.getElementById("share-url-preview");
      dom.mergeInput = document.getElementById("merge-input");
      dom.mergeBtn = document.getElementById("merge-btn");

      dom.toast = document.getElementById("toast");
    }

    function getCurrentUser() {
      if (!state.currentUserId) return null;
      return state.users.find((u) => u.id === state.currentUserId) || null;
    }

    function showToast(message) {
      if (!dom.toast) return;
      dom.toast.textContent = message;
      dom.toast.hidden = false;
      if (state.toastTimer) {
        clearTimeout(state.toastTimer);
      }
      state.toastTimer = setTimeout(() => {
        dom.toast.hidden = true;
      }, 2400);
    }

    function loadKnownNames() {
      try {
        const raw = localStorage.getItem(STORAGE_KNOWN_NAMES_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        const seen = new Set();
        const names = [];
        for (const item of parsed) {
          if (typeof item !== "string") continue;
          const clean = item.trim().slice(0, 20);
          if (!clean || seen.has(clean)) continue;
          seen.add(clean);
          names.push(clean);
        }
        return names.slice(0, 10);
      } catch (_err) {
        return [];
      }
    }

    function saveKnownNames(names) {
      try {
        localStorage.setItem(STORAGE_KNOWN_NAMES_KEY, JSON.stringify(names.slice(0, 10)));
      } catch (_err) {
        // プライベートブラウズ等で失敗しても続行
      }
    }

    function rememberKnownName(rawName) {
      const clean = typeof rawName === "string" ? rawName.trim().slice(0, 20) : "";
      if (!clean) return;
      const current = loadKnownNames().filter((n) => n !== clean);
      current.unshift(clean);
      saveKnownNames(current);
    }

    function forgetKnownName(rawName) {
      const clean = typeof rawName === "string" ? rawName.trim().slice(0, 20) : "";
      if (!clean) return;
      const filtered = loadKnownNames().filter((n) => n !== clean);
      saveKnownNames(filtered);
    }

    function saveLocalBackup() {
      try {
        localStorage.setItem(STORAGE_STATE_KEY, JSON.stringify(state.users));
        if (state.currentUserId) {
          localStorage.setItem(STORAGE_USER_ID_KEY, state.currentUserId);
        } else {
          localStorage.removeItem(STORAGE_USER_ID_KEY);
        }
      } catch (_err) {
        // プライベートブラウズ等で失敗しても続行
      }
    }

    async function persistState(options) {
      const opts = options || {};
      saveLocalBackup();
      if (!isFirebaseEnabled) {
        const hash = await encodeStateToHash(state.users);
        if (typeof history !== "undefined" && typeof history.replaceState === "function") {
          history.replaceState(null, "", "#" + hash);
        } else {
          global.location.hash = hash;
        }
        if (dom.shareModal && !dom.shareModal.hidden) {
          dom.shareUrlPreview.value = global.location.href;
        }
      } else if (!opts.skipRemoteSync) {
        scheduleFirebasePush();
      }
    }

    async function fetchFirebaseUsers() {
      if (!isFirebaseEnabled) return null;
      const res = await fetch(`${firebaseBaseUrl}/schedule.json`, { cache: "no-store" });
      if (!res.ok) throw new Error("Firebase GET failed");
      const data = await res.json();
      if (!data) return [];
      if (Array.isArray(data)) return sanitizeUsers(data);
      if (Array.isArray(data.users)) return sanitizeUsers(data.users);
      return [];
    }

    async function pushFirebaseMerged() {
      if (!isFirebaseEnabled || state.isSyncing) return;
      state.isSyncing = true;
      updateSyncBadge("同期中...");
      try {
        const remote = await fetchFirebaseUsers();
        const merged = mergeUsers(remote || [], state.users);
        const res = await fetch(`${firebaseBaseUrl}/schedule.json`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ users: merged })
        });
        if (!res.ok) throw new Error("Firebase PUT failed");
        state.users = merged;
        saveLocalBackup();
        renderAll();
        updateSyncBadge("自動同期");
      } catch (_err) {
        updateSyncBadge("オフライン");
      } finally {
        state.isSyncing = false;
      }
    }

    function scheduleFirebasePush() {
      if (!isFirebaseEnabled) return;
      if (state.syncTimer) clearTimeout(state.syncTimer);
      state.syncTimer = setTimeout(() => {
        pushFirebaseMerged();
      }, 350);
    }

    async function pullFirebaseAndRender() {
      if (!isFirebaseEnabled || state.isSyncing) return;
      try {
        const remote = await fetchFirebaseUsers();
        if (remote) {
          state.users = mergeUsers(state.users, remote);
          saveLocalBackup();
          renderAll();
          updateSyncBadge("自動同期");
        }
      } catch (_err) {
        updateSyncBadge("オフライン");
      }
    }

    function updateSyncBadge(text) {
      if (!dom.syncBadge) return;
      if (!isFirebaseEnabled) {
        dom.syncBadge.hidden = true;
        return;
      }
      dom.syncBadge.hidden = false;
      dom.syncBadge.textContent = text;
    }

    async function loadInitialState() {
      const savedUserId = (() => {
        try {
          return localStorage.getItem(STORAGE_USER_ID_KEY);
        } catch (_err) {
          return null;
        }
      })();

      if (isFirebaseEnabled) {
        updateSyncBadge("接続中...");
        try {
          const remote = await fetchFirebaseUsers();
          state.users = remote || [];
          updateSyncBadge("自動同期");
        } catch (_err) {
          updateSyncBadge("オフライン");
          state.users = loadLocalBackupUsers();
        }
      } else {
        const decoded = await decodeStateFromHash(global.location.hash);
        if (decoded !== null) {
          state.users = decoded;
        } else {
          state.users = loadLocalBackupUsers();
          if (state.users.length > 0) {
            const hash = await encodeStateToHash(state.users);
            history.replaceState(null, "", "#" + hash);
          }
        }
      }

      if (savedUserId && state.users.some((u) => u.id === savedUserId)) {
        state.currentUserId = savedUserId;
        const currentUser = getCurrentUser();
        if (currentUser) {
          rememberKnownName(currentUser.name);
        }
      } else {
        state.currentUserId = null;
      }
    }

    function loadLocalBackupUsers() {
      try {
        const raw = localStorage.getItem(STORAGE_STATE_KEY);
        if (!raw) return [];
        return sanitizeUsers(JSON.parse(raw));
      } catch (_err) {
        return [];
      }
    }

    // =========================================================
    // カレンダー計算と描画
    // =========================================================

    function getMonthMeta(year, month) {
      const firstDay = new Date(year, month - 1, 1);
      const startWeekday = firstDay.getDay();
      const daysInMonth = new Date(year, month, 0).getDate();
      return { startWeekday, daysInMonth };
    }

    function shiftMonth(delta) {
      let month = state.currentMonth + delta;
      let year = state.currentYear;
      if (month < 1) {
        month = 12;
        year -= 1;
      } else if (month > 12) {
        month = 1;
        year += 1;
      }
      state.currentYear = year;
      state.currentMonth = month;
      renderCalendars();
    }

    function goToCurrentMonth() {
      const now = getTodayParts();
      state.currentYear = now.year;
      state.currentMonth = now.month;
      renderCalendars();
    }

    function setMyDateStatus(dateKey, status) {
      const me = getCurrentUser();
      if (!me) {
        openUserModal();
        return;
      }
      const nextStatus = normalizeStatus(status);
      if (nextStatus === 0 || me.dates[dateKey] === nextStatus) {
        delete me.dates[dateKey];
      } else {
        me.dates[dateKey] = nextStatus;
      }
      me.updatedAt = Date.now();
      renderAll();
      if (!dom.dateSheet.hidden && state.activeSheetDateKey === dateKey) {
        renderDateSheetContent(dateKey);
      }
      persistState();
    }

    function renderHeader() {
      const appTitle = typeof config.title === "string" && config.title.trim()
        ? config.title.trim()
        : "日程調整";
      dom.appTitle.textContent = appTitle;
      document.title = appTitle;

      const me = getCurrentUser();
      if (me) {
        dom.userAvatar.textContent = me.name.slice(0, 1);
        dom.userChipName.textContent = me.name;
      } else {
        dom.userAvatar.textContent = "?";
        dom.userChipName.textContent = "名前を登録";
      }

      dom.participantCountPill.textContent = String(state.users.length);
      dom.overviewMemberCount.textContent = `${state.users.length}人`;
    }

    function renderTabs() {
      const isInput = state.activeTab === "input";
      dom.tabInput.classList.toggle("is-active", isInput);
      dom.tabInput.setAttribute("aria-selected", String(isInput));
      dom.tabOverview.classList.toggle("is-active", !isInput);
      dom.tabOverview.setAttribute("aria-selected", String(!isInput));

      dom.viewInput.hidden = !isInput;
      dom.viewOverview.hidden = isInput;
    }

    function renderStampPalette() {
      for (const btn of dom.stampBtns) {
        const stamp = Number(btn.dataset.stamp);
        const active = stamp === state.selectedStamp;
        btn.classList.toggle("is-selected", active);
        btn.setAttribute("aria-pressed", String(active));
      }
    }

    function renderInputCalendar() {
      const { year, month } = { year: state.currentYear, month: state.currentMonth };
      dom.inputMonthLabel.textContent = `${year}年${month}月`;
      const { startWeekday, daysInMonth } = getMonthMeta(year, month);
      const todayKey = getTodayParts().key;
      const me = getCurrentUser();
      const summaryMap = summarizeAllDates(state.users);

      const frag = document.createDocumentFragment();
      for (let i = 0; i < startWeekday; i += 1) {
        const spacer = document.createElement("div");
        spacer.className = "day-spacer";
        spacer.setAttribute("aria-hidden", "true");
        frag.appendChild(spacer);
      }

      for (let day = 1; day <= daysInMonth; day += 1) {
        const dateKey = formatDateKey(year, month, day);
        const weekday = (startWeekday + day - 1) % 7;
        const myStatus = me ? normalizeStatus(me.dates[dateKey]) : 0;
        const summary = summaryMap[dateKey];

        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "day-cell";
        if (weekday === 0) btn.classList.add("is-sun");
        if (weekday === 6) btn.classList.add("is-sat");
        if (dateKey === todayKey) btn.classList.add("is-today");
        if (myStatus) btn.classList.add(`status-${myStatus}`);
        btn.dataset.dateKey = dateKey;

        const statusDesc = myStatus ? STATUS_META[myStatus].label : "未入力";
        btn.setAttribute("aria-label", `${month}月${day}日 ${statusDesc}`);

        const numEl = document.createElement("span");
        numEl.className = "day-num";
        numEl.textContent = String(day);

        const markEl = document.createElement("span");
        markEl.className = "day-status-mark";
        markEl.textContent = myStatus ? STATUS_META[myStatus].symbol : "";

        const othersEl = document.createElement("span");
        othersEl.className = "day-others-badge";
        if (summary && summary.respondedCount > 0) {
          othersEl.textContent = `${summary.respondedCount}人`;
        }

        btn.appendChild(numEl);
        btn.appendChild(markEl);
        btn.appendChild(othersEl);
        frag.appendChild(btn);
      }

      dom.inputCalendar.replaceChildren(frag);
    }

    function renderOverviewCalendar() {
      const { year, month } = { year: state.currentYear, month: state.currentMonth };
      dom.overviewMonthLabel.textContent = `${year}年${month}月`;
      const { startWeekday, daysInMonth } = getMonthMeta(year, month);
      const todayKey = getTodayParts().key;
      const summaryMap = summarizeAllDates(state.users);
      const filteredUser = state.highlightedUserId
        ? state.users.find((u) => u.id === state.highlightedUserId) || null
        : null;

      const frag = document.createDocumentFragment();
      for (let i = 0; i < startWeekday; i += 1) {
        const spacer = document.createElement("div");
        spacer.className = "day-spacer";
        spacer.setAttribute("aria-hidden", "true");
        frag.appendChild(spacer);
      }

      for (let day = 1; day <= daysInMonth; day += 1) {
        const dateKey = formatDateKey(year, month, day);
        const weekday = (startWeekday + day - 1) % 7;
        const summary = summaryMap[dateKey];

        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "day-cell";
        if (weekday === 0) btn.classList.add("is-sun");
        if (weekday === 6) btn.classList.add("is-sat");
        if (dateKey === todayKey) btn.classList.add("is-today");
        btn.dataset.dateKey = dateKey;
        btn.setAttribute("aria-label", `${month}月${day}日の詳細を見る`);

        const numEl = document.createElement("span");
        numEl.className = "day-num";
        numEl.textContent = String(day);
        btn.appendChild(numEl);

        if (filteredUser) {
          const st = normalizeStatus(filteredUser.dates[dateKey]);
          const markEl = document.createElement("span");
          markEl.className = "day-status-mark";
          if (st) {
            btn.classList.add(`status-${st}`);
            markEl.textContent = STATUS_META[st].symbol;
          } else {
            btn.classList.add("is-filtered-dim");
          }
          btn.appendChild(markEl);
          const spacerBadge = document.createElement("span");
          spacerBadge.className = "day-others-badge";
          btn.appendChild(spacerBadge);
        } else {
          const countsEl = document.createElement("div");
          countsEl.className = "heat-counts";

          if (summary && summary.respondedCount > 0) {
            if (summary.allOk) {
              btn.classList.add("heat-all-ok");
            } else if (summary.ngCount > 0) {
              btn.classList.add("heat-has-ng");
            } else if (summary.okCount > 0) {
              btn.classList.add("heat-no-ng");
            } else if (summary.tryCount > 0) {
              btn.classList.add("heat-try-only");
            } else {
              btn.classList.add("heat-unsure-only");
            }

            if (summary.okCount > 0) {
              const s = document.createElement("span");
              s.className = "heat-ok";
              s.textContent = `○${summary.okCount}`;
              countsEl.appendChild(s);
            }
            if (summary.tryCount > 0) {
              const s = document.createElement("span");
              s.className = "heat-try";
              s.textContent = `△${summary.tryCount}`;
              countsEl.appendChild(s);
            }
            if (summary.ngCount > 0) {
              const s = document.createElement("span");
              s.className = "heat-ng";
              s.textContent = `×${summary.ngCount}`;
              countsEl.appendChild(s);
            } else if (summary.okCount === 0 && summary.tryCount === 0 && summary.unsureCount > 0) {
              const s = document.createElement("span");
              s.className = "heat-unsure";
              s.textContent = `？${summary.unsureCount}`;
              countsEl.appendChild(s);
            }
          }
          btn.appendChild(countsEl);
        }

        frag.appendChild(btn);
      }

      dom.overviewCalendar.replaceChildren(frag);
    }

    function renderParticipantChips() {
      dom.clearFilterBtn.hidden = !state.highlightedUserId;
      if (state.users.length === 0) {
        const empty = document.createElement("div");
        empty.className = "empty-state";
        empty.textContent = "まだ参加者がいません。最初の名前を登録しましょう。";
        dom.participantChips.replaceChildren(empty);
        return;
      }

      const frag = document.createDocumentFragment();
      for (const user of state.users) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "member-chip";
        if (user.id === state.currentUserId) btn.classList.add("is-me");
        if (user.id === state.highlightedUserId) btn.classList.add("is-active");
        btn.dataset.userId = user.id;

        const nameSpan = document.createElement("span");
        nameSpan.textContent = user.name;

        const countSpan = document.createElement("span");
        countSpan.className = "member-chip-count";
        const enteredCount = Object.keys(user.dates || {}).length;
        countSpan.textContent = `${enteredCount}日`;

        btn.appendChild(nameSpan);
        btn.appendChild(countSpan);
        frag.appendChild(btn);
      }
      dom.participantChips.replaceChildren(frag);
    }

    function renderRecommendations() {
      const topDates = computeRecommendations(state.users, 5);
      if (topDates.length === 0) {
        const empty = document.createElement("div");
        empty.className = "empty-state";
        empty.textContent = "予定が入力されると、みんなが行きやすい日を自動でピックアップします。";
        dom.recommendationsList.replaceChildren(empty);
        return;
      }

      const frag = document.createDocumentFragment();
      for (const item of topDates) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "rec-card";
        if (item.allOk) btn.classList.add("is-perfect");
        btn.dataset.dateKey = item.dateKey;

        const left = document.createElement("div");
        left.className = "rec-left";

        const dateRow = document.createElement("div");
        dateRow.className = "rec-date-row";

        const dateText = document.createElement("span");
        dateText.className = "rec-date";
        dateText.textContent = formatDateLabelJa(item.dateKey);
        dateRow.appendChild(dateText);

        if (item.allOk) {
          const badge = document.createElement("span");
          badge.className = "rec-badge is-perfect";
          badge.textContent = "全員大丈夫!";
          dateRow.appendChild(badge);
        } else if (item.ngCount === 0) {
          const badge = document.createElement("span");
          badge.className = "rec-badge is-no-ng";
          badge.textContent = "×なし";
          dateRow.appendChild(badge);
        }

        const counts = document.createElement("div");
        counts.className = "rec-counts";

        const items = [
          { cls: "c-ok", text: `○ ${item.okCount}` },
          { cls: "c-try", text: `△ ${item.tryCount}` },
          { cls: "c-unsure", text: `？ ${item.unsureCount}` },
          { cls: "c-ng", text: `× ${item.ngCount}` }
        ];
        for (const c of items) {
          const span = document.createElement("span");
          span.className = c.cls;
          span.textContent = c.text;
          counts.appendChild(span);
        }

        left.appendChild(dateRow);
        left.appendChild(counts);

        const arrow = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        arrow.setAttribute("viewBox", "0 0 20 20");
        arrow.setAttribute("fill", "currentColor");
        arrow.setAttribute("aria-hidden", "true");
        arrow.setAttribute("class", "rec-arrow");
        const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
        path.setAttribute("fill-rule", "evenodd");
        path.setAttribute(
          "d",
          "M7.21 14.77a.75.75 0 01.02-1.06L11.168 10 7.23 6.29a.75.75 0 111.04-1.08l4.5 4.25a.75.75 0 010 1.08l-4.5 4.25a.75.75 0 01-1.06-.02z"
        );
        path.setAttribute("clip-rule", "evenodd");
        arrow.appendChild(path);

        btn.appendChild(left);
        btn.appendChild(arrow);
        frag.appendChild(btn);
      }

      dom.recommendationsList.replaceChildren(frag);
    }

    function renderScheduleTable() {
      const summaryMap = summarizeAllDates(state.users);
      const dateKeys = Object.keys(summaryMap).sort();

      if (state.users.length === 0 || dateKeys.length === 0) {
        const empty = document.createElement("div");
        empty.className = "empty-state";
        empty.textContent = "まだ予定が入力されている日がありません。";
        dom.scheduleTableWrap.replaceChildren(empty);
        return;
      }

      const table = document.createElement("table");
      table.className = "schedule-table";

      const thead = document.createElement("thead");
      const headRow = document.createElement("tr");
      const thDate = document.createElement("th");
      thDate.textContent = "日付";
      headRow.appendChild(thDate);

      for (const user of state.users) {
        const th = document.createElement("th");
        th.textContent = user.name;
        headRow.appendChild(th);
      }
      thead.appendChild(headRow);
      table.appendChild(thead);

      const tbody = document.createElement("tbody");
      for (const dateKey of dateKeys) {
        const tr = document.createElement("tr");
        tr.dataset.dateKey = dateKey;

        const tdDate = document.createElement("td");
        tdDate.textContent = formatDateLabelJa(dateKey);
        tr.appendChild(tdDate);

        for (const user of state.users) {
          const st = normalizeStatus(user.dates[dateKey]);
          const td = document.createElement("td");
          const pill = document.createElement("span");
          pill.className = `status-pill s-${st}`;
          pill.textContent = st ? STATUS_META[st].symbol : "−";
          td.appendChild(pill);
          tr.appendChild(td);
        }

        tbody.appendChild(tr);
      }

      table.appendChild(tbody);
      dom.scheduleTableWrap.replaceChildren(table);
    }

    function renderCalendars() {
      renderInputCalendar();
      renderOverviewCalendar();
    }

    function renderOverview() {
      renderParticipantChips();
      renderRecommendations();
      renderOverviewCalendar();
      renderScheduleTable();
    }

    function renderAll() {
      renderHeader();
      renderTabs();
      renderStampPalette();
      renderInputCalendar();
      renderOverview();
    }

    // =========================================================
    // モーダル & ボトムシート
    // =========================================================

    function openUserModal(isStartup) {
      const me = getCurrentUser();
      const totalChoices = renderExistingUsersList();

      if (isStartup && totalChoices > 0) {
        dom.userModalTitle.textContent = "だれとして使いますか？";
        dom.userModalDesc.textContent =
          "名前を選ぶとそのまま予定の入力・確認ができます。";
        dom.renameSection.hidden = true;
        dom.newUserLabel.textContent = "新しい名前で登録";
        dom.userSubmitBtn.textContent = "はじめる";
      } else if (me) {
        dom.userModalTitle.textContent = "参加者の切替・名前変更";
        dom.userModalDesc.textContent =
          "別の人として新しく予定を入れるか、登録済みの名前に切り替えられます。";
        dom.renameSection.hidden = false;
        dom.renameInput.value = me.name;
        dom.newUserLabel.textContent = "別の人として新しく登録";
        dom.userSubmitBtn.textContent = "追加";
      } else {
        dom.userModalTitle.textContent = "まずは名前を登録";
        dom.userModalDesc.textContent = totalChoices > 0
          ? "あなたの名前を入力するか、すでに登録されている名前を選んでください。"
          : "あなたの名前を入れると、そのままカレンダーに予定を入力できます。";
        dom.renameSection.hidden = true;
        dom.newUserLabel.textContent = "あなたの名前";
        dom.userSubmitBtn.textContent = "はじめる";
      }

      dom.userModalClose.hidden = Boolean(isStartup && !me && totalChoices === 0);
      dom.userNameInput.value = "";
      dom.userModal.hidden = false;
      setTimeout(() => {
        if (!me && totalChoices === 0) dom.userNameInput.focus();
      }, 40);
    }

    function closeUserModal() {
      if (!getCurrentUser() && state.users.length === 0 && loadKnownNames().length === 0) {
        return;
      }
      dom.userModal.hidden = true;
    }

    function renderExistingUsersList() {
      const existingNames = new Set(state.users.map((u) => u.name.trim()));
      const extraKnownNames = loadKnownNames().filter(
        (name) => !existingNames.has(name.trim())
      );
      const totalChoices = state.users.length + extraKnownNames.length;

      if (totalChoices === 0) {
        dom.existingUsersSection.hidden = true;
        dom.newUserDivider.hidden = true;
        dom.existingUsersList.replaceChildren();
        return 0;
      }

      dom.existingUsersSection.hidden = false;
      dom.newUserDivider.hidden = false;

      const orderedUsers = [...state.users].sort((a, b) => {
        if (a.id === state.currentUserId) return -1;
        if (b.id === state.currentUserId) return 1;
        return 0;
      });

      const frag = document.createDocumentFragment();

      for (const user of orderedUsers) {
        const row = document.createElement("div");
        row.className = "existing-user-row";

        const isCurrent = user.id === state.currentUserId;
        const selectBtn = document.createElement("button");
        selectBtn.type = "button";
        selectBtn.className = "existing-user-btn";
        if (isCurrent) {
          selectBtn.classList.add("is-current");
        }
        selectBtn.dataset.selectUserId = user.id;

        const nameWrap = document.createElement("span");
        nameWrap.className = "existing-user-name-wrap";

        const nameSpan = document.createElement("span");
        nameSpan.textContent = user.name;
        nameWrap.appendChild(nameSpan);

        if (isCurrent) {
          const lastBadge = document.createElement("span");
          lastBadge.className = "user-last-badge";
          lastBadge.textContent = "前回";
          nameWrap.appendChild(lastBadge);
        }

        const metaSpan = document.createElement("span");
        metaSpan.className = "existing-user-meta";
        const count = Object.keys(user.dates || {}).length;
        metaSpan.textContent = isCurrent ? `選択中 (${count}日)` : `${count}日入力`;

        selectBtn.appendChild(nameWrap);
        selectBtn.appendChild(metaSpan);

        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "btn-delete-user";
        delBtn.textContent = "削除";
        delBtn.dataset.deleteUserId = user.id;
        delBtn.setAttribute("aria-label", `${user.name}を削除`);

        row.appendChild(selectBtn);
        row.appendChild(delBtn);
        frag.appendChild(row);
      }

      for (const savedName of extraKnownNames) {
        const row = document.createElement("div");
        row.className = "existing-user-row";

        const selectBtn = document.createElement("button");
        selectBtn.type = "button";
        selectBtn.className = "existing-user-btn is-saved-profile";
        selectBtn.dataset.quickRegisterName = savedName;

        const nameWrap = document.createElement("span");
        nameWrap.className = "existing-user-name-wrap";

        const nameSpan = document.createElement("span");
        nameSpan.textContent = savedName;
        nameWrap.appendChild(nameSpan);

        const metaSpan = document.createElement("span");
        metaSpan.className = "existing-user-meta";
        metaSpan.textContent = "以前登録した名前";

        selectBtn.appendChild(nameWrap);
        selectBtn.appendChild(metaSpan);
        row.appendChild(selectBtn);
        frag.appendChild(row);
      }

      dom.existingUsersList.replaceChildren(frag);
      return totalChoices;
    }

    function registerNewUser(rawName) {
      const name = rawName.trim().slice(0, 20);
      if (!name) {
        showToast("名前を入力してください");
        return;
      }

      rememberKnownName(name);

      const duplicate = state.users.find((u) => u.name.trim() === name);
      if (duplicate) {
        state.currentUserId = duplicate.id;
        saveLocalBackup();
        dom.userModal.hidden = true;
        renderAll();
        showToast(`${duplicate.name} さんとして読み込みました`);
        return;
      }

      const newUser = {
        id: createUserId(),
        name,
        updatedAt: Date.now(),
        dates: {}
      };
      state.users.push(newUser);
      state.currentUserId = newUser.id;
      dom.userModal.hidden = true;
      renderAll();
      persistState();
      showToast(`${name} さんを登録しました`);
    }

    function renameCurrentUser() {
      const me = getCurrentUser();
      if (!me) return;
      const nextName = dom.renameInput.value.trim().slice(0, 20);
      if (!nextName) {
        showToast("新しい名前を入力してください");
        return;
      }
      me.name = nextName;
      me.updatedAt = Date.now();
      rememberKnownName(nextName);
      renderAll();
      renderExistingUsersList();
      persistState();
      showToast(`名前を「${nextName}」に変更しました`);
    }

    function deleteUserById(userId) {
      const target = state.users.find((u) => u.id === userId);
      if (!target) return;
      if (!global.confirm(`「${target.name}」さんの予定データを削除しますか？`)) {
        return;
      }
      forgetKnownName(target.name);
      state.users = state.users.filter((u) => u.id !== userId);
      if (state.currentUserId === userId) {
        state.currentUserId = state.users[0] ? state.users[0].id : null;
      }
      if (state.highlightedUserId === userId) {
        state.highlightedUserId = null;
      }
      renderAll();
      renderExistingUsersList();
      persistState();
      showToast("削除しました");
    }

    function openDateSheet(dateKey) {
      state.activeSheetDateKey = dateKey;
      dom.dateSheetTitle.textContent = formatFullDateLabelJa(dateKey);
      renderDateSheetContent(dateKey);
      dom.dateSheet.hidden = false;
    }

    function closeDateSheet() {
      dom.dateSheet.hidden = true;
      state.activeSheetDateKey = null;
    }

    function renderDateSheetContent(dateKey) {
      const me = getCurrentUser();
      const myStatus = me ? normalizeStatus(me.dates[dateKey]) : 0;
      dom.quickEditWho.textContent = me
        ? `${me.name} さんの回答を変更`
        : "自分の名前を登録すると回答できます";

      for (const btn of dom.sheetQuickBtns) {
        const st = Number(btn.dataset.sheetStamp);
        btn.classList.toggle("is-active", st !== 0 && st === myStatus);
      }

      const buckets = { 1: [], 2: [], 3: [], 4: [], 0: [] };
      for (const user of state.users) {
        const st = normalizeStatus(user.dates[dateKey]);
        buckets[st].push(user.name);
      }

      const groupDefs = [
        { code: 1, title: "○ 大丈夫" },
        { code: 2, title: "△ 頑張れば行ける" },
        { code: 3, title: "？ よくわからない" },
        { code: 4, title: "× いけない" },
        { code: 0, title: "未回答" }
      ];

      const frag = document.createDocumentFragment();
      for (const def of groupDefs) {
        const members = buckets[def.code];
        const card = document.createElement("div");
        card.className = "sheet-group";

        const header = document.createElement("div");
        header.className = `sheet-group-header s-${def.code}`;
        const titleSpan = document.createElement("span");
        titleSpan.textContent = def.title;
        const countSpan = document.createElement("span");
        countSpan.textContent = `${members.length}人`;
        header.appendChild(titleSpan);
        header.appendChild(countSpan);
        card.appendChild(header);

        if (members.length === 0) {
          const empty = document.createElement("div");
          empty.className = "sheet-empty-note";
          empty.textContent = "該当なし";
          card.appendChild(empty);
        } else {
          const pills = document.createElement("div");
          pills.className = "sheet-member-pills";
          for (const memberName of members) {
            const pill = document.createElement("span");
            pill.className = "sheet-member-pill";
            pill.textContent = memberName;
            pills.appendChild(pill);
          }
          card.appendChild(pills);
        }

        frag.appendChild(card);
      }

      dom.dateSheetGroups.replaceChildren(frag);
    }

    async function openShareModal() {
      await persistState({ skipRemoteSync: true });
      dom.shareUrlPreview.value = global.location.href;
      dom.nativeShareBtn.hidden = typeof navigator.share !== "function";
      dom.mergeInput.value = "";
      if (isFirebaseEnabled) {
        dom.shareModeDesc.textContent =
          "リアルタイム同期が有効です。このURLをみんなに送ると、同じカレンダー上で自動更新されます。";
      } else {
        dom.shareModeDesc.textContent =
          "今の画面のURLにみんなの予定がすべて入っています。予定を入れたらリンクをコピーしてLINEなどで送ってください。";
      }
      dom.shareModal.hidden = false;
    }

    function closeShareModal() {
      dom.shareModal.hidden = true;
    }

    async function copyShareUrl() {
      const url = dom.shareUrlPreview.value || global.location.href;
      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
          await navigator.clipboard.writeText(url);
        } else {
          dom.shareUrlPreview.select();
          document.execCommand("copy");
        }
        showToast("共有リンクをコピーしました");
      } catch (_err) {
        dom.shareUrlPreview.select();
        showToast("URLを選択しました。コピーして共有してください");
      }
    }

    async function nativeShareUrl() {
      if (typeof navigator.share !== "function") return;
      try {
        await navigator.share({
          title: dom.appTitle.textContent || "日程調整",
          text: "日程調整の予定を入力しました！確認・入力をお願いします。",
          url: global.location.href
        });
      } catch (_err) {
        // キャンセル時は何もしない
      }
    }

    async function mergeFromInput() {
      const raw = dom.mergeInput.value.trim();
      if (!raw) {
        showToast("相手の共有リンクを貼り付けてください");
        return;
      }
      const incoming = await decodeStateFromHash(raw);
      if (!incoming) {
        showToast("有効な共有リンクが読み取れませんでした");
        return;
      }
      state.users = mergeUsers(state.users, incoming);
      dom.mergeInput.value = "";
      renderAll();
      await persistState();
      dom.shareUrlPreview.value = global.location.href;
      showToast("予定を合体しました");
    }

    // =========================================================
    // イベント登録
    // =========================================================

    function bindEvents() {
      dom.tabInput.addEventListener("click", () => {
        state.activeTab = "input";
        renderTabs();
      });

      dom.tabOverview.addEventListener("click", () => {
        state.activeTab = "overview";
        renderTabs();
        renderOverview();
      });

      dom.inputPrevMonth.addEventListener("click", () => shiftMonth(-1));
      dom.inputNextMonth.addEventListener("click", () => shiftMonth(1));
      dom.inputTodayBtn.addEventListener("click", goToCurrentMonth);

      dom.overviewPrevMonth.addEventListener("click", () => shiftMonth(-1));
      dom.overviewNextMonth.addEventListener("click", () => shiftMonth(1));
      dom.overviewTodayBtn.addEventListener("click", goToCurrentMonth);

      for (const btn of dom.stampBtns) {
        btn.addEventListener("click", () => {
          state.selectedStamp = Number(btn.dataset.stamp);
          renderStampPalette();
        });
      }

      dom.inputCalendar.addEventListener("click", (event) => {
        const cell = event.target.closest(".day-cell");
        if (!cell || !cell.dataset.dateKey) return;
        setMyDateStatus(cell.dataset.dateKey, state.selectedStamp);
      });

      dom.overviewCalendar.addEventListener("click", (event) => {
        const cell = event.target.closest(".day-cell");
        if (!cell || !cell.dataset.dateKey) return;
        openDateSheet(cell.dataset.dateKey);
      });

      dom.recommendationsList.addEventListener("click", (event) => {
        const card = event.target.closest(".rec-card");
        if (!card || !card.dataset.dateKey) return;
        openDateSheet(card.dataset.dateKey);
      });

      dom.scheduleTableWrap.addEventListener("click", (event) => {
        const row = event.target.closest("tr[data-date-key]");
        if (!row) return;
        openDateSheet(row.dataset.dateKey);
      });

      dom.participantChips.addEventListener("click", (event) => {
        const chip = event.target.closest(".member-chip");
        if (!chip || !chip.dataset.userId) return;
        const userId = chip.dataset.userId;
        state.highlightedUserId =
          state.highlightedUserId === userId ? null : userId;
        renderParticipantChips();
        renderOverviewCalendar();
      });

      dom.clearFilterBtn.addEventListener("click", () => {
        state.highlightedUserId = null;
        renderParticipantChips();
        renderOverviewCalendar();
      });

      // ユーザーモーダル
      dom.userChipBtn.addEventListener("click", () => openUserModal(false));
      dom.userModalClose.addEventListener("click", closeUserModal);
      dom.userModal.addEventListener("click", (event) => {
        if (event.target === dom.userModal) closeUserModal();
      });

      dom.newUserForm.addEventListener("submit", (event) => {
        event.preventDefault();
        registerNewUser(dom.userNameInput.value);
      });

      dom.renameSaveBtn.addEventListener("click", renameCurrentUser);

      dom.existingUsersList.addEventListener("click", (event) => {
        const selectBtn = event.target.closest("[data-select-user-id]");
        if (selectBtn) {
          state.currentUserId = selectBtn.dataset.selectUserId;
          const me = getCurrentUser();
          if (me) {
            rememberKnownName(me.name);
          }
          saveLocalBackup();
          dom.userModal.hidden = true;
          renderAll();
          if (me) showToast(`${me.name} さんに切り替えました`);
          return;
        }
        const quickBtn = event.target.closest("[data-quick-register-name]");
        if (quickBtn) {
          registerNewUser(quickBtn.dataset.quickRegisterName);
          return;
        }
        const delBtn = event.target.closest("[data-delete-user-id]");
        if (delBtn) {
          deleteUserById(delBtn.dataset.deleteUserId);
        }
      });

      // 日付詳細シート
      dom.dateSheetClose.addEventListener("click", closeDateSheet);
      dom.dateSheet.addEventListener("click", (event) => {
        if (event.target === dom.dateSheet) closeDateSheet();
      });

      for (const btn of dom.sheetQuickBtns) {
        btn.addEventListener("click", () => {
          if (!state.activeSheetDateKey) return;
          setMyDateStatus(state.activeSheetDateKey, Number(btn.dataset.sheetStamp));
        });
      }

      // 共有モーダル
      dom.shareBtn.addEventListener("click", openShareModal);
      dom.shareModalClose.addEventListener("click", closeShareModal);
      dom.shareModal.addEventListener("click", (event) => {
        if (event.target === dom.shareModal) closeShareModal();
      });
      dom.copyLinkBtn.addEventListener("click", copyShareUrl);
      dom.nativeShareBtn.addEventListener("click", nativeShareUrl);
      dom.mergeBtn.addEventListener("click", mergeFromInput);

      global.addEventListener("hashchange", async () => {
        if (isFirebaseEnabled) return;
        const decoded = await decodeStateFromHash(global.location.hash);
        if (decoded !== null) {
          state.users = decoded;
          if (!state.users.some((u) => u.id === state.currentUserId)) {
            state.currentUserId = null;
          }
          saveLocalBackup();
          renderAll();
        }
      });

      if (isFirebaseEnabled) {
        setInterval(() => {
          if (document.visibilityState === "visible") {
            pullFirebaseAndRender();
          }
        }, 10000);

        document.addEventListener("visibilitychange", () => {
          if (document.visibilityState === "visible") {
            pullFirebaseAndRender();
          }
        });
      }
    }

    async function init() {
      cacheDom();
      bindEvents();
      await loadInitialState();
      renderAll();
      openUserModal(true);
    }

    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", init);
    } else {
      init();
    }
  }

  // Node.js テスト向けエクスポート
  if (typeof module !== "undefined" && module.exports) {
    module.exports = {
      STATUS_OK,
      STATUS_TRY,
      STATUS_UNSURE,
      STATUS_NG,
      formatDateKey,
      parseDateKey,
      formatDateLabelJa,
      extractHashToken,
      encodeStateToHash,
      decodeStateFromHash,
      mergeUsers,
      computeRecommendations,
      summarizeAllDates
    };
  }
})(typeof window !== "undefined" ? window : globalThis);
