/* PR.Social Worker — popup */

const $ = (id) => document.getElementById(id);
const MAX_LOG_ITEMS = 25;

let state = null;
let settingsOpen = false;
let settingsDirty = false;
let toastTimer = null;
let refreshTimer = null;
let queueStats = null;
let lastQueueFetch = 0;

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function send(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (response) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
      } else {
        resolve(response || { ok: false, error: "no_response" });
      }
    });
  });
}

function timeOf(ts) {
  if (!ts) return "-";
  return new Date(ts).toLocaleTimeString("id-ID", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function toast(message, tone = "info") {
  const el = $("toast");
  el.textContent = message;
  el.className = `toast show${tone === "error" ? " error" : ""}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.className = "toast";
  }, 2600);
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

function renderStatus() {
  const bar = $("statusBar");
  const settings = state.settings || {};
  const runtime = state.runtime || {};

  let tone = "info";
  let text = "Siap";

  if (!settings.username) {
    tone = "warn";
    text = "Belum diatur — isi username IG";
  } else if (runtime.reporting) {
    tone = "info";
    text = "Menyinkronkan status...";
  } else if (runtime.checking) {
    tone = "info";
    text = "Mengecek task baru...";
  } else if (runtime.queueError) {
    tone = "error";
    text = `Supabase: ${runtime.queueError}`;
  } else if (runtime.lastError) {
    tone = "error";
    text = `Error: ${runtime.lastError}`;
  } else if (settings.autoPoll === false) {
    tone = "warn";
    text = "Dijeda — otomatis nonaktif";
  } else if ((runtime.accountState || "").toLowerCase() === "checking") {
    tone = "warn";
    text = "Like kamu sedang direview sistem";
  } else if ((runtime.accountState || "").toLowerCase() === "confirmed") {
    tone = "ok";
    text =
      state.mode === "queue"
        ? "Supabase • akun aktif (FOLLOW)"
        : "Akun aktif • mode FOLLOW";
  } else if (runtime.accountState) {
    tone = "ok";
    text = `Online • mode LIKE (${runtime.accountState})`;
  } else {
    tone = "info";
    text = state.mode === "queue" ? "Supabase • siap" : "Siap mencari task";
  }

  bar.className = `status ${tone}`;
  $("statusText").textContent = text;
  $("accountLabel").textContent = settings.username
    ? `@${settings.username}`
    : "@belum-diatur";
}

function renderMode() {
  const queue = state.mode === "queue";
  const chip = $("modeChip");
  chip.textContent = queue ? "SUPABASE" : "LANGSUNG";
  chip.className = `mode-chip${queue ? " queue" : ""}`;
  $("queueCard").hidden = !queue;
  if (queue) renderQueueStats();
}

function renderQueueStats() {
  if (!queueStats) {
    $("qPending").textContent = "-";
    $("qProcessing").textContent = "-";
    $("qDone").textContent = "-";
    $("qFailed").textContent = "-";
    return;
  }

  $("qPending").textContent = queueStats.pending ?? "-";
  $("qProcessing").textContent = queueStats.processing ?? "-";
  $("qDone").textContent = queueStats.done ?? "-";
  $("qFailed").textContent = queueStats.failed ?? "-";
  $("queueError").textContent = queueStats.ok
    ? ""
    : queueStats.error || "Gagal memuat antrean";
  $("queueUpdated").textContent = lastQueueFetch
    ? `update ${timeOf(lastQueueFetch)}`
    : "";
}

async function loadQueueStats(force = false) {
  if (state?.mode !== "queue") return;
  if (!force && Date.now() - lastQueueFetch < 8000) return;
  lastQueueFetch = Date.now();

  const res = await send({ type: "queueStats" });
  if (!res || res.mode !== "queue") return;
  queueStats = res;
  renderQueueStats();
  renderStats();
}

function renderTask() {
  const task = state.task;
  const taskCard = $("taskCard");
  const emptyCard = $("emptyCard");

  taskCard.hidden = !task;
  emptyCard.hidden = !!task;
  if (!task) return;

  const action = task.action === "FOLLOW" ? "FOLLOW" : "LIKE";
  const actionEl = $("taskAction");
  actionEl.textContent = action;
  actionEl.dataset.action = action;

  const urlEl = $("taskUrl");
  urlEl.textContent = task.url;
  urlEl.href = task.url;

  const source = task.source === "supabase" ? " • antrean" : "";
  $("taskId").textContent = `Order #${task.id}${source}`;
  $("taskTime").textContent = `Didapat ${timeOf(task.gotAt)}`;

  const syncing = Boolean(task.syncing);
  const reportBtn = $("btnReport");
  reportBtn.disabled = syncing;
  reportBtn.textContent = syncing ? "Menyinkronkan..." : "✅ Tandai selesai";

  $("btnOpen").disabled = syncing;
  $("btnSkip").disabled = syncing;
}

function renderStats() {
  // Mode antrean: angka diambil dari Supabase karena reward diisi bot
  // Termux setelah laporan diterima PR.Social.
  if (state?.mode === "queue" && queueStats?.ok) {
    $("statDone").textContent = queueStats.done ?? 0;
    $("statFail").textContent = queueStats.failed ?? 0;
    $("statReward").textContent = `$${Number(queueStats.reward || 0).toFixed(4)}`;
    return;
  }

  const stats = state.stats || {};
  $("statDone").textContent = stats.done || 0;
  $("statFail").textContent = stats.fail || 0;
  $("statReward").textContent = `$${Number(stats.reward || 0).toFixed(2)}`;
}

function renderLog() {
  const list = $("logList");
  list.innerHTML = "";

  const entries = (state.log || []).slice(0, MAX_LOG_ITEMS);
  if (!entries.length) {
    const li = document.createElement("li");
    li.className = "muted small";
    li.textContent = "Belum ada aktivitas.";
    list.append(li);
    return;
  }

  for (const entry of entries) {
    const li = document.createElement("li");
    li.className = `log-level-${entry.level || "info"}`;

    const time = document.createElement("span");
    time.className = "log-time";
    time.textContent = timeOf(entry.t);

    const msg = document.createElement("span");
    msg.className = "log-msg";
    msg.textContent = entry.msg;

    li.append(time, msg);
    list.append(li);
  }
}

function renderFooter() {
  const lastPoll = state.runtime?.lastPoll;
  $("lastPoll").textContent = lastPoll
    ? `Cek terakhir ${timeOf(lastPoll)}`
    : "Belum pernah cek";
}

function fillSettings() {
  const settings = state.settings || {};

  $("inpToken").value = settings.token || "";
  $("inpUsername").value = settings.username || "";
  $("inpSbUrl").value = settings.supabaseUrl || "";
  $("inpSbKey").value = settings.supabaseKey || "";

  const interval = Number(settings.pollSeconds) || 60;
  const select = $("inpInterval");
  if (![...select.options].some((opt) => Number(opt.value) === interval)) {
    const opt = document.createElement("option");
    opt.value = String(interval);
    opt.textContent = `${interval} detik`;
    select.append(opt);
  }
  select.value = String(interval);

  $("inpAutoPoll").checked = settings.autoPoll !== false;
  $("inpAutoOpen").checked = settings.autoOpen !== false;
  $("inpCloseAfter").checked = settings.closeAfterReport !== false;
  $("inpNotify").checked = settings.notify !== false;
  $("inpAutoClick").checked = settings.autoClick !== false;
  $("inpKeepWorker").checked = settings.keepWorkerTab !== false;
}

function render() {
  if (!state) return;
  renderMode();
  renderStatus();
  renderTask();
  renderStats();
  renderLog();
  renderFooter();
  if (settingsOpen && !settingsDirty) fillSettings();
}

async function refresh() {
  const res = await send({ type: "getState" });

  if (res && res.settings) {
    state = res;
    render();
    void loadQueueStats();
    return;
  }

  // Background belum siap / error: tetap tampilkan UI kosong.
  if (!state) {
    state = {
      settings: {},
      mode: "direct",
      task: null,
      stats: null,
      log: [],
      runtime: {},
    };
    render();
  }
}

/* ------------------------------------------------------------------ */
/* Actions                                                             */
/* ------------------------------------------------------------------ */

async function doPoll() {
  const btn = $("btnPoll");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Mengecek...";
  }

  const res = await send({ type: "poll" });

  if (btn) {
    btn.disabled = false;
    btn.textContent = "Cek task sekarang";
  }

  if (!res?.ok) {
    const error = res?.error || "gagal";
    if (error === "belum_diatur") {
      toast("Isi username IG dulu di Pengaturan", "error");
      openSettings();
    } else {
      toast(`Gagal cek task: ${error}`, "error");
    }
  } else if (res.busy) {
    toast("Masih ada task aktif");
  } else if (res.cooldown) {
    toast("Jeda antar task, coba lagi sebentar");
  } else if (res.skipped) {
    toast("Task sedang diambil worker lain");
  } else if (res.empty) {
    toast("Belum ada task tersedia");
  } else if (res.task) {
    toast(`Task ${res.task.action} didapat!`);
  }

  await refresh();
  void loadQueueStats(true);
}

async function doReport() {
  const btn = $("btnReport");
  btn.disabled = true;
  btn.textContent = "Menyimpan...";

  const res = await send({ type: "report" });

  if (res?.ok) {
    toast("Aksi ditandai selesai — bot akan melapor");
  } else {
    toast(`Gagal menandai: ${res?.error || "unknown"}`, "error");
  }

  await refresh();
}

async function doOpen() {
  const res = await send({ type: "open" });
  if (!res?.ok) toast(`Gagal buka link: ${res?.error || "unknown"}`, "error");
}

async function doSkip() {
  if (!window.confirm("Lewati task ini?")) return;
  const res = await send({ type: "skip" });
  if (res?.ok) {
    toast("Task dilewati");
  } else {
    toast(`Gagal: ${res?.error || "unknown"}`, "error");
  }
  await refresh();
}

function openSettings() {
  settingsOpen = true;
  settingsDirty = false;
  $("settingsPanel").hidden = false;
  fillSettings();
  $("inpToken").focus();
}

function closeSettings() {
  settingsOpen = false;
  settingsDirty = false;
  $("settingsPanel").hidden = true;
}

async function saveSettings() {
  const payload = {
    token: $("inpToken").value.trim(),
    username: $("inpUsername").value.trim(),
    supabaseUrl: $("inpSbUrl").value.trim(),
    supabaseKey: $("inpSbKey").value.trim(),
    pollSeconds: Number($("inpInterval").value),
    autoPoll: $("inpAutoPoll").checked,
    autoOpen: $("inpAutoOpen").checked,
    closeAfterReport: $("inpCloseAfter").checked,
    notify: $("inpNotify").checked,
    autoClick: $("inpAutoClick").checked,
    keepWorkerTab: $("inpKeepWorker").checked,
  };

  const btn = $("btnSave");
  btn.disabled = true;
  btn.textContent = "Menyimpan...";

  const res = await send({ type: "saveSettings", settings: payload });

  btn.disabled = false;
  btn.textContent = "Simpan pengaturan";

  if (res?.ok) {
    settingsDirty = false;
    toast("Pengaturan disimpan");
    await refresh();
  } else {
    toast(`Gagal simpan: ${res?.error || "unknown"}`, "error");
  }
}

/* ------------------------------------------------------------------ */
/* Wiring                                                              */
/* ------------------------------------------------------------------ */

function bind() {
  $("btnPoll").addEventListener("click", doPoll);
  $("btnReport").addEventListener("click", doReport);
  $("btnOpen").addEventListener("click", doOpen);
  $("taskUrl").addEventListener("click", (event) => {
    event.preventDefault();
    void doOpen();
  });
  $("btnSkip").addEventListener("click", doSkip);

  $("btnSettings").addEventListener("click", () => {
    if (settingsOpen) closeSettings();
    else openSettings();
  });
  $("btnCloseSettings").addEventListener("click", closeSettings);
  $("btnSave").addEventListener("click", saveSettings);

  $("btnTestSb").addEventListener("click", async () => {
    const btn = $("btnTestSb");
    const msg = $("sbTestMsg");
    btn.disabled = true;
    btn.textContent = "Menguji...";
    msg.className = "note small";
    msg.textContent = "";

    const res = await send({
      type: "testSupabase",
      url: $("inpSbUrl").value.trim(),
      key: $("inpSbKey").value.trim(),
    });

    btn.disabled = false;
    btn.textContent = "Tes koneksi Supabase";

    if (res?.ok) {
      msg.className = "note small ok";
      msg.textContent = `✅ Terhubung (${res.ms} ms) • tabel tasks terbaca`;
    } else {
      msg.className = "note small err";
      msg.textContent = `❌ ${res?.error || "Gagal terhubung"}`;
    }
  });

  $("btnClearLog").addEventListener("click", async () => {
    await send({ type: "clearLog" });
    await refresh();
  });

  for (const id of [
    "inpToken",
    "inpUsername",
    "inpSbUrl",
    "inpSbKey",
    "inpInterval",
    "inpAutoPoll",
    "inpAutoClick",
    "inpKeepWorker",
    "inpAutoOpen",
    "inpCloseAfter",
    "inpNotify",
  ]) {
    const el = $(id);
    el.addEventListener("input", () => {
      settingsDirty = true;
    });
    el.addEventListener("change", () => {
      settingsDirty = true;
    });
  }

  chrome.storage.onChanged.addListener((_changes, area) => {
    if (area !== "local") return;
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(refresh, 150);
  });

  // Refresh ringan selama popup terbuka.
  setInterval(refresh, 3000);
}

document.addEventListener("DOMContentLoaded", async () => {
  bind();
  await refresh();
  if (!state?.settings?.username) {
    openSettings();
  }
});
