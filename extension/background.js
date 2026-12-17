/* PR.Social Worker — background service worker
 *
 * Satu mode: task diambil dari tabel `tasks` di Supabase (diisi bot Termux),
 * dikerjakan otomatis di tab Instagram, lalu ditandai selesai. Laporan ke
 * PR.Social dikirim bot Termux, bukan oleh ekstensi ini.
 */

importScripts("defaults.js");

const POLL_ALARM = "pr-social-poll";
const RETRY_ALARM = "pr-social-retry";
const LOG_LIMIT = 120;
const QUEUE_TICK_MIN_MS = 3000;
const TASK_MAX_AGE_MS = 5.5 * 60 * 1000;
const WORKER_HOME = "https://www.instagram.com/";

const DEFAULT_SETTINGS = {
  token: "",
  username: "",
  supabaseUrl: "",
  supabaseKey: "",
  pollSeconds: 60,
  autoPoll: true,
  autoOpen: true,
  closeAfterReport: true,
  notify: true,
  autoClick: true,
  keepWorkerTab: true,
};

class ApiError extends Error {
  constructor(message, { flood = false, retryAfter = null } = {}) {
    super(message);
    this.name = "ApiError";
    this.flood = flood;
    this.retryAfter = retryAfter;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const todayKey = () => new Date().toLocaleDateString("en-CA");
const rand = (min, max) => Math.round(min + Math.random() * (max - min));

/** fetch dengan batas waktu, supaya laporan/klaim tidak menggantung. */
function fetchWithTimeout(url, options = {}, timeoutMs = 20000) {
  if (typeof AbortSignal !== "undefined" && AbortSignal.timeout) {
    return fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetch(url, { ...options, signal: controller.signal }).finally(() =>
    clearTimeout(timer)
  );
}

function isQueueMode(settings) {
  return Boolean(settings && settings.supabaseUrl && settings.supabaseKey);
}

/* ------------------------------------------------------------------ */
/* Storage helpers                                                     */
/* ------------------------------------------------------------------ */

async function getSettings() {
  const { settings } = await chrome.storage.local.get("settings");
  const merged = { ...DEFAULT_SETTINGS, ...(settings || {}) };

  // Nilai dari defaults.js dipakai kalau storage belum punya isinya.
  // Ini membuat Supabase langsung aktif setelah reload tanpa isi manual.
  if (typeof PR_DEFAULTS !== "undefined") {
    for (const key of ["token", "username", "supabaseUrl", "supabaseKey"]) {
      if (!merged[key] && PR_DEFAULTS[key]) merged[key] = PR_DEFAULTS[key];
    }
  }

  return merged;
}

async function setRuntime(patch) {
  const { runtime } = await chrome.storage.local.get("runtime");
  await chrome.storage.local.set({ runtime: { ...(runtime || {}), ...patch } });
}

async function addLog(level, msg) {
  const { log } = await chrome.storage.local.get("log");
  const list = Array.isArray(log) ? log : [];
  if (list[0] && list[0].level === level && list[0].msg === msg) return;
  list.unshift({ t: Date.now(), level, msg });
  await chrome.storage.local.set({ log: list.slice(0, LOG_LIMIT) });
}

async function updateStats(kind, reward = null) {
  const { stats } = await chrome.storage.local.get("stats");
  const key = todayKey();
  const next =
    stats && stats.date === key
      ? { ...stats }
      : { date: key, done: 0, fail: 0, reward: 0 };

  if (kind === "done") {
    next.done += 1;
    const value = Number(reward);
    if (Number.isFinite(value)) {
      next.reward = Math.round((next.reward + value) * 100) / 100;
    }
  } else {
    next.fail += 1;
  }

  await chrome.storage.local.set({ stats: next });
}

async function setBadge(text, color = "#22c55e") {
  try {
    await chrome.action.setBadgeBackgroundColor({ color });
    await chrome.action.setBadgeText({ text: text || "" });
  } catch (_) {
    /* badge tidak penting */
  }
}

let workerIdCache = null;
async function getWorkerId() {
  if (workerIdCache) return workerIdCache;
  const { workerId } = await chrome.storage.local.get("workerId");
  if (workerId) {
    workerIdCache = workerId;
    return workerId;
  }
  const id = `ext-${Math.random().toString(36).slice(2, 10)}`;
  await chrome.storage.local.set({ workerId: id });
  workerIdCache = id;
  return id;
}

/* ------------------------------------------------------------------ */
/* Supabase REST                                                       */
/* ------------------------------------------------------------------ */

async function sbRequest(settings, method, path, { body = null, prefer = null } = {}) {
  const base = String(settings.supabaseUrl || "").replace(/\/+$/, "");
  const url = `${base}/rest/v1/${path}`;
  const headers = {
    apikey: settings.supabaseKey,
    Authorization: `Bearer ${settings.supabaseKey}`,
    Accept: "application/json",
  };
  if (body) headers["Content-Type"] = "application/json";
  if (prefer) headers.Prefer = prefer;

  let res;
  try {
    res = await fetchWithTimeout(url, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      cache: "no-store",
    });
  } catch (_) {
    throw new ApiError("supabase_koneksi_putus");
  }

  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch (_) {
      data = null;
    }
  }

  if (!res.ok) {
    const detail =
      data?.message || data?.error_description || data?.error || `supabase_http_${res.status}`;
    throw new ApiError(String(detail));
  }

  return data;
}

/* ------------------------------------------------------------------ */
/* Tab helpers                                                         */
/* ------------------------------------------------------------------ */

async function tabExists(tabId) {
  if (tabId == null) return false;
  try {
    await chrome.tabs.get(tabId);
    return true;
  } catch (_) {
    return false;
  }
}

function normalizePath(value) {
  try {
    return new URL(value).pathname.replace(/\/+$/, "").toLowerCase();
  } catch (_) {
    return "";
  }
}

const MEDIA_KINDS = new Set(["p", "reel", "reels", "tv"]);

function pathSegments(value) {
  return normalizePath(value).split("/").filter(Boolean);
}

function mediaCode(value) {
  const seg = pathSegments(value);
  if (!seg.length) return "";
  if (MEDIA_KINDS.has(seg[0])) return seg[1] || "";
  if (seg.length >= 3 && MEDIA_KINDS.has(seg[1])) return seg[2] || "";
  return "";
}

function sameTarget(currentUrl, targetUrl) {
  const current = normalizePath(currentUrl);
  const target = normalizePath(targetUrl);
  if (!target) return false;
  if (current === target) return true;
  const code = mediaCode(targetUrl);
  if (code && mediaCode(currentUrl) === code) return true;
  const here = pathSegments(currentUrl);
  const want = pathSegments(targetUrl);
  return want.length === 1 && here[0] === want[0];
}

function isLoginPath(value) {
  return /^\/(accounts\/login|challenge|checkpoint|accounts\/emailsignup)/.test(
    normalizePath(value)
  );
}

/** Link task harus benar-benar halaman Instagram. */
function isInstagramUrl(value) {
  try {
    const url = new URL(value);
    return /(^|\.)instagram\.com$/i.test(url.hostname);
  } catch (_) {
    return false;
  }
}

async function openTaskTab(task) {
  const { runtime } = await chrome.storage.local.get("runtime");
  const isQueue = task?.source === "supabase";
  const candidate = isQueue
    ? runtime?.workerTabId ?? runtime?.taskTabId
    : runtime?.taskTabId;

  if (candidate != null && (await tabExists(candidate))) {
    try {
      const tab = await chrome.tabs.get(candidate);
      if (sameTarget(tab.url, task.url)) {
        // Sudah di halaman yang sama: jangan reload, cukup fokuskan.
        await chrome.tabs.update(candidate, { active: true });
      } else if (!isLoginPath(tab.url) || !isQueue) {
        await chrome.tabs.update(candidate, { url: task.url, active: true });
      }
      if (tab?.windowId != null) {
        try {
          await chrome.windows.update(tab.windowId, { focused: true });
        } catch (_) {
          /* browser tanpa dukungan windows API */
        }
      }
      await setRuntime({
        taskTabId: candidate,
        workerTabId: isQueue ? candidate : runtime?.workerTabId,
      });
      return candidate;
    } catch (_) {
      /* gagal update, buat tab baru */
    }
  }

  const tab = await chrome.tabs.create({ url: task.url, active: true });
  const patch = { taskTabId: tab.id };
  if (isQueue) patch.workerTabId = tab.id;
  await setRuntime(patch);
  return tab.id;
}

async function ensureTaskTab(task, { reload = false } = {}) {
  const { runtime } = await chrome.storage.local.get("runtime");
  const id = runtime?.taskTabId ?? runtime?.workerTabId;

  if (await tabExists(id)) {
    try {
      const tab = await chrome.tabs.get(id);
      const past = Date.now() - (runtime?.lastTaskNav || 0);
      if (
        reload ||
        (!sameTarget(tab.url, task.url) && !isLoginPath(tab.url) && past > 8000)
      ) {
        // Halaman kerja melenceng (mis. user pindah tab) atau perlu dimuat
        // ulang setelah browser bangun dari kondisi beku.
        await chrome.tabs.update(id, { url: task.url, active: true });
        await setRuntime({ lastTaskNav: Date.now() });
      }
    } catch (_) {
      /* biarkan, heartbeat berikutnya mencoba lagi */
    }
    if (runtime?.taskTabId !== id) await setRuntime({ taskTabId: id });
    return id;
  }
  return openTaskTab(task);
}

async function ensureWorkerTab() {
  const settings = await getSettings();
  if (!isQueueMode(settings) || !settings.keepWorkerTab || !settings.autoPoll) {
    return;
  }

  const { runtime } = await chrome.storage.local.get("runtime");
  if (await tabExists(runtime?.workerTabId)) return;

  const tab = await chrome.tabs.create({ url: WORKER_HOME, active: false });
  await setRuntime({ workerTabId: tab.id });
  await addLog("info", "Tab kerja Instagram dibuka untuk polling cepat");
}

/* ------------------------------------------------------------------ */
/* Queue mode                                                          */
/* ------------------------------------------------------------------ */

let queueBusy = false;
let lastQueueTick = 0;
const syncingIds = new Set();

async function queueTick({ force = false } = {}) {
  const settings = await getSettings();
  if (!isQueueMode(settings)) {
    await setRuntime({
      queueError: "Supabase URL/key belum diisi",
      lastQueueCheck: Date.now(),
    });
    return { ok: false, error: "supabase_belum_diatur" };
  }
  if (queueBusy) return { ok: true, busy: true };
  if (!force && Date.now() - lastQueueTick < QUEUE_TICK_MIN_MS) {
    return { ok: true, throttled: true };
  }

  queueBusy = true;
  lastQueueTick = Date.now();

  try {
    const { task, runtime } = await chrome.storage.local.get(["task", "runtime"]);

    if (task) {
      if (task.source !== "supabase") return { ok: true, busy: true };

      if (task.syncing) {
        const synced = await syncQueueTask(task);
        return { ok: true, syncing: true, synced };
      }

      // Task bisa sudah ditandai final oleh bot (mis. timeout) atau worker lain.
      // Cek berkala supaya ekstensi tidak macet menahan task lama.
      const lastCheck = runtime?.lastTaskStatusCheck || 0;
      if (task.dbId && Date.now() - lastCheck > 20000) {
        await setRuntime({ lastTaskStatusCheck: Date.now() });
        try {
          const rows = await sbRequest(
            settings,
            "GET",
            `tasks?id=eq.${encodeURIComponent(task.dbId)}&select=status`
          );
          const status = Array.isArray(rows) ? rows[0]?.status : null;
          if (status && status !== "processing") {
            await chrome.storage.local.remove("task");
            await setBadge("");
            await setRuntime({
              cooldownUntil: Date.now() + 5000,
              reporting: false,
              checking: false,
            });
            await addLog(
              "warn",
              `Task #${task.id} sudah ${status} di Supabase, dilepas dari ekstensi.`
            );
            return { ok: true, cleared: true, status };
          }
        } catch (_) {
          /* jaringan bermasalah: coba lagi nanti */
        }
      }

      // Task lama yang sempat menunggu lapor ulang: alihkan ke mode baru,
      // bot Termux yang akan melaporkannya.
      if (task.reportPending) {
        const converted = {
          ...task,
          syncing: true,
          reportPending: false,
          reportTries: 0,
          reportNextAt: 0,
          reportError: null,
          result: "action_done",
        };
        await chrome.storage.local.set({ task: converted });
        await addLog("info", `Task #${task.id} dialihkan ke laporan bot.`);
        await syncQueueTask(converted);
        return { ok: true, actionDone: true };
      }

      // Jaring pengaman terakhir kalau task menggantung terlalu lama.
      const age = Date.now() - (task.gotAt || 0);
      if (age > TASK_MAX_AGE_MS) {
        // Tab Chrome sering dibekukan saat layar mati / HP tidur, sehingga
        // aksi belum sempat berjalan. Begitu browser bangun, muat ulang
        // halaman dan beri satu kesempatan lagi sebelum menyerah.
        if (!task.staleRetry) {
          const retryTask = { ...task, gotAt: Date.now(), staleRetry: true };
          await chrome.storage.local.set({ task: retryTask });
          await addLog(
            "warn",
            `Task #${task.id} tertahan ${Math.round(age / 1000)}s, muat ulang halaman dan coba sekali lagi.`
          );
          await ensureTaskTab(retryTask, { reload: true });
          return { ok: true, retrying: true, task: retryTask };
        }

        const failed = {
          ...task,
          syncing: true,
          result: "failed",
          error: "timeout_lokal",
        };
        await chrome.storage.local.set({ task: failed });
        await addLog("warn", `Task #${task.id} terlalu lama, tandai gagal.`);
        await syncQueueTask(failed);
        return { ok: true, timeout: true };
      }

      await ensureTaskTab(task);
      return { ok: true, busy: true, task };
    }

    if (runtime?.cooldownUntil && Date.now() < runtime.cooldownUntil) {
      return { ok: true, cooldown: true };
    }

    const rows = await sbRequest(
      settings,
      "GET",
      "tasks?status=eq.pending&order=created_at.asc&limit=1" +
        "&select=id,order_id,url,action,account"
    );

    if (!Array.isArray(rows) || !rows.length) {
      await setRuntime({ lastQueueCheck: Date.now(), queueError: null });
      return { ok: true, empty: true };
    }

    const row = rows[0];

    if (!isInstagramUrl(row.url)) {
      await sbRequest(settings, "PATCH", `tasks?id=eq.${encodeURIComponent(row.id)}`, {
        body: {
          status: "failed",
          error: "link_tidak_valid",
          finished_at: new Date().toISOString(),
        },
        prefer: "return=minimal",
      });
      await addLog(
        "error",
        `Task ${row.action} #${row.order_id} link tidak valid, dilewati.`
      );
      await setRuntime({
        cooldownUntil: Date.now() + rand(5000, 10000),
        lastQueueCheck: Date.now(),
      });
      return { ok: true, invalid: true };
    }

    const claimed = await sbRequest(
      settings,
      "PATCH",
      `tasks?id=eq.${encodeURIComponent(row.id)}&status=eq.pending`,
      {
        body: {
          status: "processing",
          worker: await getWorkerId(),
          claimed_at: new Date().toISOString(),
        },
        prefer: "return=representation",
      }
    );

    if (!Array.isArray(claimed) || !claimed.length) {
      return { ok: true, skipped: "sudah_diklaim" };
    }

    const newTask = {
      source: "supabase",
      dbId: row.id,
      id: row.order_id,
      action: row.action,
      url: row.url,
      account: row.account,
      gotAt: Date.now(),
      phase: "acting",
    };

    await chrome.storage.local.set({ task: newTask });
    await setBadge("1");
    await setRuntime({ lastQueueCheck: Date.now(), queueError: null, lastError: null });
    await addLog("success", `Task ${row.action} dari antrean • ${row.url}`);
    notifyTask(newTask, settings);

    await openTaskTab(newTask);
    return { ok: true, task: newTask };
  } catch (err) {
    const message = err?.message || "queue_error";
    await setRuntime({ queueError: message, lastQueueCheck: Date.now() });
    await addLog("error", `Antrean Supabase: ${message}`);
    return { ok: false, error: message };
  } finally {
    queueBusy = false;
  }
}

async function syncQueueTask(task) {
  const settings = await getSettings();
  if (!isQueueMode(settings)) return false;
  if (syncingIds.has(task.dbId)) return false;
  syncingIds.add(task.dbId);

  let body;
  if (task.result === "done") {
    body = {
      status: "done",
      reward: task.reward ?? null,
      error: null,
      finished_at: new Date().toISOString(),
    };
  } else if (task.result === "action_done") {
    // Aksi Instagram sudah selesai. Baris ditandai `done` +
    // `error=awaiting_report`; bot Termux yang akan mengirim laporan ke
    // PR.Social lalu mengisi reward dan finished_at.
    body = { status: "done", reward: null, error: "awaiting_report" };
  } else {
    body = {
      status: "failed",
      error: task.error || "unknown",
      finished_at: new Date().toISOString(),
    };
  }

  try {
    await sbRequest(settings, "PATCH", `tasks?id=eq.${encodeURIComponent(task.dbId)}`, {
      body,
      prefer: "return=minimal",
    });
  } catch (err) {
    await setRuntime({ queueError: `sync: ${err?.message || "error"}` });
    await addLog("error", `Gagal update Supabase: ${err?.message || "error"}`);
    return false;
  } finally {
    syncingIds.delete(task.dbId);
  }

  if (task.result === "done") {
    await updateStats("done", task.reward);
  } else if (task.result !== "action_done") {
    await updateStats("fail");
  }
  await chrome.storage.local.remove("task");
  await setBadge("");

  const cooldown =
    task.result === "action_done"
      ? rand(3000, 6000)
      : task.result === "done"
        ? rand(15000, 30000)
        : rand(10000, 15000);
  await setRuntime({
    cooldownUntil: Date.now() + cooldown,
    queueError: null,
    lastError: null,
    reporting: false,
    checking: false,
  });

  if (task.result === "done") {
    await addLog(
      "success",
      `Selesai • reward $${Number(task.reward || 0).toFixed(2)}`
    );
    if (settings.notify) notifyDone(task.reward);
  } else if (task.result !== "action_done") {
    // action_done bukan kegagalan: log suksesnya sudah ditulis di
    // handleQueueResult.
    await addLog("error", `Task gagal: ${task.error || "unknown"}`);
  }

  chrome.alarms.create(RETRY_ALARM, { delayInMinutes: 0.5 });
  return true;
}

async function handleQueueResult(message) {
  const { task } = await chrome.storage.local.get("task");
  if (!task || task.source !== "supabase") {
    return { ok: false, error: "tidak_ada_task" };
  }
  if (task.syncing) return { ok: false, error: "sedang_sinkron" };

  if (!message.ok) {
    const failed = {
      ...task,
      syncing: true,
      reportPending: false,
      result: "failed",
      error: message.reason || "aksi_gagal",
    };
    await chrome.storage.local.set({ task: failed });
    await addLog("error", `Aksi ${task.action} gagal: ${failed.error}`);
    const synced = await syncQueueTask(failed);
    return synced
      ? { ok: true, failed: true, error: failed.error }
      : { ok: false, error: "sync_gagal" };
  }

  // Aksi Instagram sudah berhasil. Laporan ke PR.Social sekarang dikirim
  // bot Termux (di sana order_id asli tersedia), jadi extension cukup
  // menandai task siap dilaporkan.
  const updated = {
    ...task,
    syncing: true,
    reportPending: false,
    result: "action_done",
    error: null,
  };
  await chrome.storage.local.set({ task: updated });
  await addLog(
    "success",
    `Aksi ${task.action} #${task.id} selesai, menunggu bot melapor ke PR.Social.`
  );
  await syncQueueTask(updated);

  return { ok: true, actionDone: true, reward: null, error: null };
}

async function queueStats() {
  const settings = await getSettings();
  if (!isQueueMode(settings)) {
    return { ok: false, mode: "queue", error: "Supabase URL/key belum diisi" };
  }

  const start = new Date();
  start.setHours(0, 0, 0, 0);
  const since = encodeURIComponent(start.toISOString());

  const count = async (filter) => {
    const rows = await sbRequest(
      settings,
      "GET",
      `tasks?select=id&limit=1000&${filter}`
    );
    return Array.isArray(rows) ? rows.length : 0;
  };

  try {
    const [pending, processing, done, failed, doneRows] = await Promise.all([
      count("status=eq.pending"),
      count("status=eq.processing"),
      count(`status=eq.done&finished_at=gte.${since}`),
      count(`status=eq.failed&finished_at=gte.${since}`),
      sbRequest(
        settings,
        "GET",
        `tasks?select=reward&status=eq.done&finished_at=gte.${since}&limit=1000`
      ),
    ]);
    // Reward diisi bot Termux saat laporan ke PR.Social diterima.
    const reward = Array.isArray(doneRows)
      ? doneRows.reduce((sum, row) => sum + Number(row.reward || 0), 0)
      : 0;
    return {
      ok: true,
      mode: "queue",
      pending,
      processing,
      done,
      failed,
      reward: Math.round(reward * 10000) / 10000,
    };
  } catch (err) {
    return { ok: false, mode: "queue", error: err?.message || "stats_error" };
  }
}

/* ------------------------------------------------------------------ */
/* Akuisisi task                                                       */
/* ------------------------------------------------------------------ */

// Ekstensi TIDAK PERNAH mengambil task dari PR.Social.
// Satu-satunya sumber task adalah tabel `tasks` di Supabase yang diisi bot
// Termux. Jalur getOrder lama sengaja dihapus supaya ekstensi tidak bisa
// diam-diam mengambil/memesan order sendiri.

/* ------------------------------------------------------------------ */
/* Shared                                                              */
/* ------------------------------------------------------------------ */

function notifyTask(task, settings) {
  if (!settings.notify) return;
  try {
    const promise = chrome.notifications.create(`pr-task-${task.id}`, {
      type: "basic",
      iconUrl: "icons/icon128.png",
      title: `Task ${task.action} baru`,
      message: task.url,
      priority: 2,
    });
    if (promise && promise.catch) promise.catch(() => {});
  } catch (_) {
    /* notifikasi opsional */
  }
}

function notifyDone(reward) {
  try {
    const promise = chrome.notifications.create("pr-done", {
      type: "basic",
      iconUrl: "icons/icon128.png",
      title: "Task selesai ✅",
      message: `Laporan diterima • reward $${Number(reward || 0).toFixed(2)}`,
      priority: 1,
    });
    if (promise && promise.catch) promise.catch(() => {});
  } catch (_) {
    /* notifikasi opsional */
  }
}

async function skipTask() {
  const { task } = await chrome.storage.local.get("task");
  if (!task) return { ok: false, error: "tidak_ada_task" };

  if (task.source === "supabase") {
    if (task.syncing) {
      await syncQueueTask(task);
      return { ok: true };
    }
    const failed = {
      ...task,
      syncing: true,
      result: "failed",
      error: "dilewati_manual",
    };
    await chrome.storage.local.set({ task: failed });
    await addLog("warn", `Task ${task.action} dilewati manual (#${task.id})`);
    await syncQueueTask(failed);
    return { ok: true };
  }

  await chrome.storage.local.remove("task");
  await setBadge("");
  await setRuntime({ taskTabId: null });
  await addLog("warn", `Task ${task.action} dilewati manual (#${task.id})`);
  return { ok: true };
}

/* ------------------------------------------------------------------ */
/* Settings & state                                                    */
/* ------------------------------------------------------------------ */

async function ensureAlarm() {
  const settings = await getSettings();
  await chrome.alarms.clear(POLL_ALARM);
  if (!settings.autoPoll || !settings.token || !settings.username) return;

  // Antrean Supabase selalu dicek tiap 30 detik (polling cepat via tab kerja).
  chrome.alarms.create(POLL_ALARM, { periodInMinutes: 0.5 });
}

async function saveSettings(patch = {}) {
  const settings = await getSettings();
  const next = { ...settings };

  for (const key of Object.keys(DEFAULT_SETTINGS)) {
    if (patch && Object.prototype.hasOwnProperty.call(patch, key)) {
      next[key] = patch[key];
    }
  }

  next.token = String(next.token || "").trim();
  next.username = String(next.username || "")
    .trim()
    .replace(/^@+/, "");
  next.supabaseUrl = String(next.supabaseUrl || "")
    .trim()
    .replace(/\/+$/, "");
  next.supabaseKey = String(next.supabaseKey || "").trim();
  next.pollSeconds = Math.max(
    30,
    Math.min(600, Number(next.pollSeconds) || 60)
  );
  next.autoPoll = Boolean(next.autoPoll);
  next.autoOpen = Boolean(next.autoOpen);
  next.closeAfterReport = Boolean(next.closeAfterReport);
  next.notify = Boolean(next.notify);
  next.autoClick = Boolean(next.autoClick);
  next.keepWorkerTab = Boolean(next.keepWorkerTab);

  await chrome.storage.local.set({ settings: next });
  await ensureAlarm();

  const queueReady = isQueueMode(next);
  await addLog(
    "info",
    queueReady
      ? "Pengaturan disimpan (mode Supabase)"
      : "Pengaturan disimpan — Supabase URL/key belum diisi"
  );

  if (next.token && next.username) {
    if (queueReady) {
      void ensureWorkerTab();
      if (next.autoPoll) void queueTick({ force: true });
    } else {
      await setRuntime({ queueError: "Supabase URL/key belum diisi" });
    }
  }

  return { ok: true, settings: next };
}

async function getState() {
  const store = await chrome.storage.local.get([
    "task",
    "stats",
    "log",
    "runtime",
  ]);
  const settings = await getSettings();
  return {
    settings,
    // Ekstensi hanya punya satu sumber task: Supabase (diisi bot Termux).
    // Mode "direct" lama sudah dihapus supaya ekstensi tidak pernah memanggil
    // getOrder / mengambil task sendiri dari PR.Social.
    mode: "queue",
    queueReady: isQueueMode(settings),
    task: store.task || null,
    stats: store.stats || null,
    log: Array.isArray(store.log) ? store.log : [],
    runtime: store.runtime || {},
  };
}

/* ------------------------------------------------------------------ */
/* Messages                                                            */
/* ------------------------------------------------------------------ */

async function handleMessage(message, sender) {
  switch (message?.type) {
    case "getState":
      return getState();

    case "poll": {
      const settings = await getSettings();
      if (!isQueueMode(settings)) {
        await setRuntime({
          queueError: "Supabase URL/key belum diisi",
          lastQueueCheck: Date.now(),
        });
        return { ok: false, error: "supabase_belum_diatur" };
      }
      return queueTick({ force: true });
    }

    case "report": {
      // Tombol "tandai selesai": tidak ada laporan ke PR.Social dari sini.
      const { task } = await chrome.storage.local.get("task");
      if (!task) return { ok: false, error: "tidak_ada_task" };
      if (task.source !== "supabase") return { ok: false, error: "task_lama" };
      return handleQueueResult({ ok: true });
    }

    case "queueResult":
      return handleQueueResult(message);

    case "debugLog": {
      const level = ["info", "success", "warn", "error"].includes(message.level)
        ? message.level
        : "info";
      await addLog(level, `IG: ${message.msg || ""}`);
      return { ok: true };
    }

    case "skip":
      return skipTask();

    case "open": {
      const { task } = await chrome.storage.local.get("task");
      if (!task) return { ok: false, error: "tidak_ada_task" };
      await openTaskTab(task);
      return { ok: true };
    }

    case "queueStats":
      return queueStats();

    case "testSupabase": {
      const base = await getSettings();
      const settings = {
        ...base,
        supabaseUrl: String(message.url ?? base.supabaseUrl ?? "").trim(),
        supabaseKey: String(message.key ?? base.supabaseKey ?? "").trim(),
      };
      if (!isQueueMode(settings)) {
        return { ok: false, error: "URL/key Supabase belum diisi" };
      }
      try {
        const started = Date.now();
        const rows = await sbRequest(settings, "GET", "tasks?select=id&limit=1");
        return {
          ok: true,
          ms: Date.now() - started,
          rows: Array.isArray(rows) ? rows.length : 0,
        };
      } catch (err) {
        return { ok: false, error: err?.message || "gagal_terhubung" };
      }
    }

    case "workerHeartbeat": {
      const settings = await getSettings();
      if (!isQueueMode(settings)) {
        return { ok: true, mode: "queue", error: "supabase_belum_diatur" };
      }

      // Pakai tab IG yang sedang terbuka sebagai tab kerja.
      const tabId = sender?.tab?.id;
      if (tabId != null) {
        const { runtime, task } = await chrome.storage.local.get([
          "runtime",
          "task",
        ]);
        const alive = await tabExists(runtime?.workerTabId);
        if ((!alive || runtime?.workerTabId == null) && !task) {
          await setRuntime({ workerTabId: tabId });
        }
      }

      if (!settings.autoPoll) {
        const { task } = await chrome.storage.local.get("task");
        return { ok: true, mode: "queue", task: task || null, paused: true };
      }

      const result = await queueTick();
      const { task } = await chrome.storage.local.get("task");
      return { ...result, task: task || null, mode: "queue" };
    }

    case "saveSettings":
      return saveSettings(message.settings || {});

    case "clearLog":
      await chrome.storage.local.set({ log: [] });
      return { ok: true };

    default:
      return { ok: false, error: "perintah_tidak_dikenal" };
  }
}

/* ------------------------------------------------------------------ */
/* Lifecycle                                                           */
/* ------------------------------------------------------------------ */

async function bootstrap() {
  const { settings } = await chrome.storage.local.get("settings");

  if (!settings) {
    const seed = {
      ...DEFAULT_SETTINGS,
      token:
        typeof PR_DEFAULTS !== "undefined" ? PR_DEFAULTS.token || "" : "",
      username:
        typeof PR_DEFAULTS !== "undefined" ? PR_DEFAULTS.username || "" : "",
    };
    if (typeof PR_DEFAULTS !== "undefined") {
      seed.supabaseUrl = PR_DEFAULTS.supabaseUrl || "";
      seed.supabaseKey = PR_DEFAULTS.supabaseKey || "";
    }
    await chrome.storage.local.set({ settings: seed });
    await addLog("info", "Extension dipasang, pengaturan awal dimuat.");
  }

  await setRuntime({ checking: false });
  await ensureAlarm();

  const current = await getSettings();
  if (!current.autoPoll) return;

  if (isQueueMode(current)) {
    if (current.token && current.username) {
      await ensureWorkerTab();
      await queueTick({ force: true });
    }
  } else {
    await setRuntime({ queueError: "Supabase URL/key belum diisi" });
  }
}

chrome.runtime.onInstalled.addListener(() => {
  void bootstrap();
});

chrome.runtime.onStartup.addListener(() => {
  void bootstrap();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== POLL_ALARM && alarm.name !== RETRY_ALARM) return;
  void (async () => {
    const settings = await getSettings();
    if (isQueueMode(settings)) {
      await queueTick({ force: true });
    } else {
      await setRuntime({ queueError: "Supabase URL/key belum diisi" });
    }
  })();
});

chrome.tabs.onRemoved.addListener((tabId) => {
  void (async () => {
    const { runtime, task } = await chrome.storage.local.get([
      "runtime",
      "task",
    ]);

    if (runtime?.taskTabId === tabId) await setRuntime({ taskTabId: null });
    if (runtime?.workerTabId === tabId) await setRuntime({ workerTabId: null });

    if (
      task?.source === "supabase" &&
      !task.syncing &&
      runtime?.taskTabId === tabId
    ) {
      const failed = {
        ...task,
        syncing: true,
        result: "failed",
        error: "tab_ditutup",
      };
      await chrome.storage.local.set({ task: failed });
      await addLog("error", "Tab kerja ditutup saat task belum selesai");
      void syncQueueTask(failed);
    }
  })();
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message, sender)
    .then(sendResponse)
    .catch((err) =>
      sendResponse({ ok: false, error: err?.message || "internal_error" })
    );
  return true;
});

chrome.notifications.onClicked.addListener((id) => {
  if (!id.startsWith("pr-task-")) return;
  chrome.notifications.clear(id);
  void chrome.storage.local.get("task").then(({ task }) => {
    if (task) void openTaskTab(task);
  });
});
