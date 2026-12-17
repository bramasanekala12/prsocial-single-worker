/* PR.Social Worker — panel + eksekutor otomatis di halaman Instagram
 *
 * Task dari antrean Supabase (source = "supabase") dikerjakan otomatis:
 *   tunggu halaman siap -> klik Like/Follow -> kirim hasil ke background.
 * Satu sumber task: baris `tasks` di Supabase. Tombol di panel hanya
 * menandai aksi selesai; laporan ke PR.Social dikirim bot Termux.
 */

(() => {
  if (window.__prSocialWorkerLoaded) return;
  window.__prSocialWorkerLoaded = true;

  const HEARTBEAT_MS = 5000;
  const FIRST_DELAY_MIN = 5000;
  const FIRST_DELAY_MAX = 7000;
  const LIKE_LABELS = ["Like", "Suka"];
  const UNLIKE_LABELS = ["Unlike", "Batal Suka"];
  const FOLLOW_LABELS = ["follow", "ikuti", "follow back", "ikuti balik"];
  // "Diikuti" adalah label tombol FOLLOW setelah diklik di UI Indonesia
  // (pasangan "Ikuti" -> "Diikuti"). "Mengikuti" dipakai tab profil, tetap
  // dimasukkan untuk berjaga-jaga kalau Instagram mengubah penamaan.
  const FOLLOWING_LABELS = [
    "following",
    "mengikuti",
    "diikuti",
    "requested",
    "diminta",
  ];

  // Halaman profil/postingan yang dihapus, akun tidak ada, atau link rusak.
  // Instagram menampilkan teks ini di dalam <main> (bahasa mengikuti akun).
  const UNAVAILABLE_TEXTS = [
    "sorry, this page isn't available",
    "this page isn't available",
    "the link you followed may be broken",
    "page may have been removed",
    "this post is unavailable",
    "this content isn't available",
    "account not found",
    "maaf, halaman ini tidak tersedia",
    "halaman ini tidak tersedia",
    "tautan yang kamu ikuti mungkin rusak",
    "halaman yang anda cari tidak dapat ditemukan",
    "halaman tidak ditemukan",
    "postingan ini tidak tersedia",
    "postingan tidak tersedia",
    "konten ini tidak tersedia",
    "video ini tidak tersedia",
    "akun ini tidak tersedia",
  ];
  const UNAVAILABLE_TITLE =
    /(page not found|page isn't available|halaman tidak ditemukan|halaman tidak tersedia)/i;

  // Samakan apostrof keriting dan spasi ganda sebelum mencocokkan teks.
  const normalizeText = (value) =>
    (value || "")
      .toLowerCase()
      .replace(/[’‘`]/g, "'")
      .replace(/\s+/g, " ");

  const FAILURE_LABELS = {
    halaman_tidak_tersedia: "halaman/akun target tidak tersedia",
    login_atau_verifikasi_instagram: "perlu login/verifikasi Instagram",
    tombol_follow_tidak_ditemukan: "tombol Follow tidak ditemukan",
    tombol_like_tidak_ditemukan: "tombol Like tidak ditemukan",
    follow_tidak_terverifikasi: "follow belum terverifikasi",
    like_tidak_terverifikasi: "like belum terverifikasi",
  };

  const failureText = (reason) => FAILURE_LABELS[reason] || reason;

  const CSS = `
    :host { all: initial; }
    .card {
      width: 300px;
      background: #0f172a;
      color: #e6edf7;
      border: 1px solid #24334f;
      border-radius: 14px;
      box-shadow: 0 14px 40px rgba(0, 0, 0, 0.45);
      font-family: "Segoe UI", system-ui, -apple-system, sans-serif;
      font-size: 12px;
      overflow: hidden;
    }
    .card.hidden { display: none; }
    .head {
      display: flex;
      align-items: center;
      gap: 7px;
      padding: 9px 11px;
      background: linear-gradient(135deg, #14532d, #166534);
      border-bottom: 1px solid #24334f;
      font-weight: 600;
    }
    .bolt { font-size: 14px; }
    .title { font-size: 11px; text-transform: uppercase; letter-spacing: 0.6px; opacity: 0.9; }
    .action {
      margin-left: auto;
      font-size: 10px;
      font-weight: 700;
      letter-spacing: 0.6px;
      padding: 2px 7px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.16);
    }
    .action.like { background: #1d4ed8; }
    .action.follow { background: #7e22ce; }
    .collapse {
      background: transparent;
      border: none;
      color: #e6edf7;
      opacity: 0.75;
      cursor: pointer;
      font-size: 14px;
      line-height: 1;
      padding: 0 2px;
    }
    .collapse:hover { opacity: 1; }
    .body { padding: 10px 11px 11px; }
    .hint { margin: 0 0 7px; line-height: 1.45; color: #c8d6ea; }
    .url {
      display: block;
      color: #7dd3fc;
      font-size: 11px;
      text-decoration: none;
      word-break: break-all;
      margin-bottom: 9px;
    }
    .url:hover { text-decoration: underline; }
    .btn {
      display: block;
      width: 100%;
      padding: 9px 10px;
      border-radius: 9px;
      border: none;
      font-family: inherit;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      margin-bottom: 6px;
    }
    .btn:disabled { opacity: 0.6; cursor: default; }
    .btn.open { background: #1d4ed8; color: #fff; }
    .btn.open:hover:not(:disabled) { background: #2563eb; }
    .btn.auto { background: #a16207; color: #fff; }
    .btn.auto:hover:not(:disabled) { background: #ca8a04; }
    .btn.report { background: #15803d; color: #fff; }
    .btn.report:hover:not(:disabled) { background: #16a34a; }
    .btn.fail { background: transparent; color: #fca5a5; border: 1px solid #7f1d1d; }
    .btn.fail:hover:not(:disabled) { background: rgba(127, 29, 29, 0.25); }
    .status {
      margin: 6px 0 0;
      font-size: 11px;
      color: #9fb2cd;
      line-height: 1.4;
      min-height: 1px;
    }
    .status.ok { color: #86efac; }
    .status.err { color: #fca5a5; }
    .card.collapsed .body { display: none; }
    .card.collapsed .collapse { transform: rotate(180deg); }
  `;

  const host = document.createElement("div");
  host.id = "pr-social-worker-host";
  host.style.cssText =
    "all: initial; position: fixed; right: 16px; bottom: 16px; z-index: 2147483647;";
  const root = host.attachShadow({ mode: "open" });

  const style = document.createElement("style");
  style.textContent = CSS;

  const card = document.createElement("div");
  card.className = "card hidden";
  card.innerHTML = `
    <div class="head">
      <span class="bolt">⚡</span>
      <span class="title">PR.Social</span>
      <span class="action">TASK</span>
      <button class="collapse" type="button" title="Sembunyikan">▾</button>
    </div>
    <div class="body">
      <p class="hint"></p>
      <a class="url" target="_blank" rel="noopener"></a>
      <button class="btn open" type="button">Buka halaman target ↗</button>
      <button class="btn auto" type="button">⚡ Auto-klik sekarang</button>
      <button class="btn report" type="button">✅ Sudah, tandai selesai</button>
      <button class="btn fail" type="button">❌ Tandai gagal</button>
      <p class="status"></p>
    </div>
  `;

  root.append(style, card);
  document.documentElement.append(host);

  const el = {
    action: card.querySelector(".action"),
    hint: card.querySelector(".hint"),
    url: card.querySelector(".url"),
    open: card.querySelector(".open"),
    auto: card.querySelector(".auto"),
    report: card.querySelector(".report"),
    fail: card.querySelector(".fail"),
    status: card.querySelector(".status"),
    collapse: card.querySelector(".collapse"),
  };

  let current = null;
  let runKey = null;
  let autoBusy = false;
  let runStartedAt = 0;
  let finishedUntil = 0;
  let lastFailure = null;

  /* ------------------------------ helpers ------------------------------ */

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const send = (message) =>
    new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
          } else {
            resolve(response || { ok: false, error: "no_response" });
          }
        });
      } catch (err) {
        resolve({ ok: false, error: err?.message || "extension_reload" });
      }
    });

  function setStatus(text, tone = "") {
    if (!text) {
      el.status.textContent = "";
      el.status.className = "status";
      return;
    }
    el.status.textContent = text;
    el.status.className = `status ${tone}`.trim();
  }

  function shortUrl(url) {
    try {
      const parsed = new URL(url);
      const path = parsed.pathname.replace(/\/+$/, "");
      return `${parsed.hostname.replace("www.", "")}${path}`;
    } catch (_) {
      return url;
    }
  }

  function normalizePath(url) {
    try {
      return new URL(url).pathname.replace(/\/+$/, "").toLowerCase();
    } catch (_) {
      return "";
    }
  }

  const MEDIA_KINDS = ["p", "reel", "reels", "tv"];

  function pathSegments(url) {
    return normalizePath(url).split("/").filter(Boolean);
  }

  function mediaCode(url) {
    const seg = pathSegments(url);
    if (!seg.length) return "";
    // Format umum: /p/<code> atau /<username>/p/<code> atau /reel/<code>
    if (MEDIA_KINDS.includes(seg[0])) return seg[1] || "";
    if (seg.length >= 3 && MEDIA_KINDS.includes(seg[1])) return seg[2] || "";
    return "";
  }

  function isTargetPage(url) {
    if (!/(^|\.)instagram\.com$/i.test(location.hostname)) return false;
    const target = normalizePath(url);
    if (!target) return false;

    const herePath = normalizePath(location.href);
    if (herePath === target) return true;

    // Instagram kadang mengubah URL: /p/<code>/ -> /<username>/p/<code>/
    // atau /reel/<code>/ -> /reels/<code>/.
    const code = mediaCode(url);
    if (code && mediaCode(location.href) === code) return true;

    // Profil: /username/ kadang diakhiri query atau slash tambahan.
    const here = pathSegments(location.href);
    const want = pathSegments(url);
    if (want.length === 1 && here[0] === want[0]) return true;

    return false;
  }

  function isVisible(node) {
    if (!node) return false;
    const rect = node.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
    const style = window.getComputedStyle(node);
    return (
      style.display !== "none" &&
      style.visibility !== "hidden" &&
      style.opacity !== "0"
    );
  }

  async function waitFor(fn, timeout = 8000, interval = 400) {
    const started = Date.now();
    while (Date.now() - started < timeout) {
      const value = fn();
      if (value) return value;
      await sleep(interval);
    }
    return null;
  }

  /* --------------------------- DOM Instagram --------------------------- */

  const labelOf = (node) => {
    if (!node) return "";
    if (node.tagName && node.tagName.toLowerCase() === "title") {
      return (node.textContent || "").trim().toLowerCase();
    }
    return (node.getAttribute?.("aria-label") || "").trim().toLowerCase();
  };

  function clickableFor(node) {
    if (!node) return null;
    if (node.matches?.('button, [role="button"], a')) return node;
    const svg = node.closest?.("svg") || node;
    return svg.closest?.('button, [role="button"], a') || svg;
  }

  function iconSize(node) {
    if (!node) return 0;
    const svg = node.matches?.("svg") ? node : node.querySelector?.("svg");
    const target = svg || node;
    try {
      const rect = target.getBoundingClientRect();
      const size = Math.max(rect.width, rect.height);
      if (size) return size;
    } catch (_) {
      /* diabaikan */
    }
    return Number(target.getAttribute?.("width")) || 0;
  }

  /** Semua elemen berlabel cocok, urut dari ikon terbesar.
   *  Penting: ikon Like pada komentar berukuran ~12px, tombol Like
   *  postingan ~24px. Tanpa filter ini, auto-klik bisa menyukai komentar.
   */
  function labelMatches(labels, scope = document) {
    const wanted = labels.map((item) => item.toLowerCase());
    const out = [];
    for (const node of scope.querySelectorAll("[aria-label], svg title")) {
      if (!wanted.includes(labelOf(node))) continue;
      const control = clickableFor(node);
      if (!control) continue;
      out.push({ control, size: iconSize(control) });
    }
    return out.sort((a, b) => b.size - a.size);
  }

  /** Hanya ikon besar (tombol aksi postingan), bukan Like komentar. */
  function findBigLabelControl(labels, scope = document) {
    for (const item of labelMatches(labels, scope)) {
      if (item.size >= 16 && isVisible(item.control)) return item.control;
    }
    return null;
  }

  /** Ikon besar saja (>= 16px) supaya tidak menyentuh tombol Like komentar. */
  function hasBigLabel(labels, scope = document) {
    return labelMatches(labels, scope).some((item) => item.size >= 16);
  }

  function clickNatural(node) {
    try {
      node.scrollIntoView({ block: "center", behavior: "instant" });
    } catch (_) {
      /* diabaikan */
    }
    const rect = node.getBoundingClientRect();
    const x = rect.left + rect.width / 2;
    const y = rect.top + rect.height / 2;
    for (const type of [
      "pointerover",
      "mouseover",
      "pointerdown",
      "mousedown",
      "pointerup",
      "mouseup",
      "click",
    ]) {
      try {
        node.dispatchEvent(
          new MouseEvent(type, {
            bubbles: true,
            cancelable: true,
            clientX: x,
            clientY: y,
            view: window,
          })
        );
      } catch (_) {
        /* diabaikan */
      }
    }
    try {
      node.click();
    } catch (_) {
      /* diabaikan */
    }
  }

  function buttonText(node) {
    return (node.textContent || "").replace(/\s+/g, " ").trim().toLowerCase();
  }

  function followScopes() {
    const main = document.querySelector("main");
    return [
      main?.querySelector("header"),
      document.querySelector("header"),
      main,
    ].filter(Boolean);
  }

  function followLabel(node) {
    return (node.getAttribute("aria-label") || buttonText(node)).trim().toLowerCase();
  }

  function isFollowing(node) {
    const text = buttonText(node);
    const label = followLabel(node);
    // includes() penting karena tombol IG kadang menyertakan teks
    // tambahan (mis. "Diikuti" + label aksesibilitas) dalam satu node.
    return FOLLOWING_LABELS.some(
      (item) => text.includes(item) || label.includes(item)
    );
  }

  function findFollowButton() {
    for (const scope of followScopes()) {
      for (const node of scope.querySelectorAll('button, [role="button"]')) {
        if (!isVisible(node) || isFollowing(node)) continue;
        const text = buttonText(node);
        const label = followLabel(node);
        if (FOLLOW_LABELS.includes(text) || FOLLOW_LABELS.includes(label)) {
          return node;
        }
      }
    }
    return null;
  }

  function findFollowingState(holder) {
    for (const scope of followScopes()) {
      for (const node of scope.querySelectorAll('button, [role="button"]')) {
        if (isFollowing(node)) return node;
      }
    }
    // Instagram sering me-render ulang tombol setelah diklik, sehingga node
    // lama hilang. Cek juga wadah (parent) tombol yang barusan diklik.
    if (holder) {
      for (const node of holder.querySelectorAll('button, [role="button"]')) {
        if (isVisible(node) && isFollowing(node)) return node;
      }
    }
    return null;
  }

  function postScope() {
    return (
      document.querySelector('div[role="dialog"] article') ||
      document.querySelector("article") ||
      document
    );
  }

  function dismissOverlays() {
    const labels = ["not now", "bukan sekarang", "nanti", "close", "tutup"];
    for (const node of document.querySelectorAll('button, [role="button"]')) {
      const text = buttonText(node);
      if (labels.includes(text) && isVisible(node)) {
        try {
          node.click();
        } catch (_) {
          /* diabaikan */
        }
      }
    }
  }

  function loginWall() {
    if (
      /\/accounts\/login/.test(location.pathname) ||
      /\/challenge\//.test(location.pathname) ||
      /\/checkpoint\//.test(location.pathname)
    ) {
      return true;
    }

    // Instagram sering menampilkan modal login di URL target (bukan
    // /accounts/login). Form username / tautan login yang terlihat adalah
    // indikator yang lebih andal daripada path saja.
    const username = document.querySelector('input[name="username"]');
    if (username && isVisible(username)) return true;

    const gate =
      document.querySelector('form[action*="/accounts/login"]') ||
      document.querySelector('a[href*="/accounts/login"]');
    return Boolean(gate && isVisible(gate));
  }

  /** Halaman target hilang: akun dihapus, postingan dihapus, atau link rusak. */
  function pageUnavailable() {
    // Login wall punya penanganan sendiri; jangan dicampur.
    if (loginWall()) return false;

    if (UNAVAILABLE_TITLE.test(normalizeText(document.title))) return true;

    const scope = document.querySelector("main") || document.body;
    const text = normalizeText(scope?.innerText);
    if (!text) return false;
    return UNAVAILABLE_TEXTS.some((phrase) => text.includes(phrase));
  }

  function pageHint() {
    return {
      url: location.pathname,
      articles: document.querySelectorAll("article").length,
      likeIcons: labelMatches(LIKE_LABELS).length,
      unlikeIcons: labelMatches(UNLIKE_LABELS).length,
      followButtons: document.querySelectorAll('button, [role="button"]')
        .length,
      loggedOut: Boolean(
        document.querySelector('input[name="username"], a[href*="/accounts/login"]')
      ),
    };
  }

  /** Teks tombol yang benar-benar terlihat, supaya saat gagal kita tahu
   *  label apa yang dipakai Instagram (mis. "Ikuti", "Diikuti", "Suka").
   */
  function visibleControlLabels(limit = 12) {
    const out = [];
    for (const node of document.querySelectorAll(
      'button, [role="button"], svg[aria-label]'
    )) {
      if (out.length >= limit) break;
      if (!isVisible(node)) continue;
      const text = (node.getAttribute?.("aria-label") || buttonText(node) || "")
        .replace(/\s+/g, " ")
        .trim();
      if (!text) continue;
      out.push(text.slice(0, 40));
    }
    return out;
  }

  function failureDiag() {
    const elapsedS = runStartedAt
      ? Math.round((Date.now() - runStartedAt) / 1000)
      : null;
    return {
      ...pageHint(),
      elapsedS,
      // Waktu jauh lebih lama dari batas tunggu = tab sempat dibekukan
      // (Chrome di latar belakang), halaman baru bangun saat dicatat.
      frozen: elapsedS != null && elapsedS > 90,
      unavailable: pageUnavailable(),
      buttons: visibleControlLabels(),
    };
  }

  async function clickLike() {
    if (pageUnavailable()) {
      return {
        ok: false,
        reason: "halaman_tidak_tersedia",
        diag: failureDiag(),
      };
    }

    const scope = postScope();

    if (hasBigLabel(UNLIKE_LABELS, scope) || hasBigLabel(UNLIKE_LABELS)) {
      return { ok: true, already: true };
    }

    const control = await waitFor(
      () =>
        findBigLabelControl(LIKE_LABELS, scope) ||
        findBigLabelControl(LIKE_LABELS, document),
      15000
    );
    if (!control) {
      return {
        ok: false,
        reason: pageUnavailable()
          ? "halaman_tidak_tersedia"
          : "tombol_like_tidak_ditemukan",
        diag: failureDiag(),
      };
    }

    clickNatural(control);

    // Tunggu label berubah menjadi Unlike/Batal Suka (maks ~6 detik).
    for (let i = 0; i < 8; i += 1) {
      await sleep(750);
      if (hasBigLabel(UNLIKE_LABELS, scope) || hasBigLabel(UNLIKE_LABELS)) {
        return { ok: true };
      }
    }

    return { ok: false, reason: "like_tidak_terverifikasi", diag: failureDiag() };
  }

  async function clickFollow() {
    if (pageUnavailable()) {
      return {
        ok: false,
        reason: "halaman_tidak_tersedia",
        diag: failureDiag(),
      };
    }

    if (findFollowingState()) return { ok: true, already: true };

    const button = await waitFor(findFollowButton, 15000);
    if (!button) {
      return {
        ok: false,
        reason: pageUnavailable()
          ? "halaman_tidak_tersedia"
          : "tombol_follow_tidak_ditemukan",
        diag: failureDiag(),
      };
    }

    // Simpan wadah tombol sebelum klik: Instagram kerap mengganti node
    // tombol saat status berubah.
    const holder = button.parentElement;

    clickNatural(button);

    // Tombol berubah jadi Following/Diikuti/Requested/Diminta. Kalau label
    // lokal belum dikenal, tombol yang hilang/berubah juga dianggap berhasil
    // (klik sudah dikirim), asalkan stabil ~1,5 detik.
    let absent = 0;
    for (let i = 0; i < 16; i += 1) {
      await sleep(750);
      if (findFollowingState(holder)) return { ok: true };
      if (button.getAttribute?.("aria-pressed") === "true") {
        return { ok: true };
      }
      absent = findFollowButton() ? 0 : absent + 1;
      if (absent >= 2) return { ok: true };
    }

    return {
      ok: false,
      reason: "follow_tidak_terverifikasi",
      diag: { ...failureDiag(), clicked: buttonText(button) },
    };
  }

  /* ----------------------------- panel -------------------------------- */

  function failureFor(task) {
    if (!task) return null;
    return lastFailure && lastFailure.key === String(task.dbId)
      ? lastFailure.reason
      : null;
  }

  function renderTask(task) {
    current = task || null;

    if (!task) {
      if (autoBusy || Date.now() < finishedUntil) return;
      card.classList.add("hidden");
      return;
    }

    card.classList.remove("hidden");
    el.action.textContent = task.action === "FOLLOW" ? "FOLLOW" : "LIKE";
    el.action.className = `action ${task.action === "FOLLOW" ? "follow" : "like"}`;
    el.url.textContent = shortUrl(task.url);
    el.url.href = task.url;

    const isQueue = task.source === "supabase";
    const actionWord = task.action === "FOLLOW" ? "FOLLOW" : "LIKE";
    const onTarget = isTargetPage(task.url);
    const failure = failureFor(task);

    el.report.disabled = autoBusy;
    el.report.textContent = "✅ Sudah, tandai selesai";
    el.fail.style.display = isQueue ? "block" : "none";
    el.fail.disabled = autoBusy;
    el.fail.textContent = "❌ Tandai gagal";
    el.auto.style.display = isQueue && onTarget && !task.syncing ? "block" : "none";
    el.auto.disabled = autoBusy;
    el.auto.textContent = failure
      ? "🔄 Coba auto-klik lagi"
      : "⚡ Auto-klik sekarang";

    if (isQueue && task.syncing) {
      el.hint.textContent = "Menyinkronkan hasil ke Supabase...";
      setStatus("Jangan tutup halaman ini.");
      el.open.style.display = "none";
      el.auto.style.display = "none";
      el.fail.style.display = "none";
      el.report.disabled = true;
      el.report.textContent = "Menyinkronkan...";
      updateTargetState();
      return;
    }

    updateTargetState();
    if (!isQueue) {
      el.hint.textContent = onTarget
        ? `Kamu sudah di halaman target. Lakukan ${actionWord}, lalu tekan tombol tandai selesai.`
        : `Buka halaman target, lakukan ${actionWord}, lalu kembali dan tandai selesai.`;
    } else if (onTarget && !autoBusy) {
      el.hint.textContent = failure
        ? `Auto-klik gagal: ${failureText(failure)}. Coba lagi, atau kerjakan manual lalu tandai selesai.`
        : `Task ${actionWord} dari antrean. Auto-klik akan berjalan...`;
    }
    if (!autoBusy)
      setStatus(
        failure ? `⚠️ ${failureText(failure)}` : "",
        failure ? "err" : ""
      );
  }

  function updateTargetState() {
    if (!current) return;
    el.open.style.display = isTargetPage(current.url) ? "none" : "block";
  }

  function showFinished(ok, text) {
    finishedUntil = Date.now() + 4500;
    setStatus(text, ok ? "ok" : "err");
    el.report.disabled = true;
    el.report.textContent = ok ? "Selesai" : "Gagal";
    el.auto.style.display = "none";
    el.fail.style.display = "none";
    setTimeout(() => {
      if (Date.now() >= finishedUntil) {
        card.classList.add("hidden");
        current = null;
      }
    }, 4600);
  }

  function debugLog(level, msg) {
    const method = level === "error" ? "warn" : "log";
    try {
      console[method]("[PR.Social]", msg, pageHint());
    } catch (_) {
      /* diabaikan */
    }
    void send({ type: "debugLog", level, msg });
  }

  /* --------------------------- automation ----------------------------- */

  async function runAutomation(task) {
    if (!task || autoBusy) return;
    if (!isTargetPage(task.url)) return;

    autoBusy = true;
    runStartedAt = Date.now();
    el.report.disabled = true;
    el.auto.disabled = true;
    el.fail.disabled = true;
    el.hint.textContent =
      task.action === "FOLLOW"
        ? "Membuka profil target, menunggu halaman siap..."
        : "Menunggu halaman postingan siap...";
    setStatus("Auto-klik berjalan...");
    debugLog("info", `Auto-klik ${task.action} dimulai di ${location.pathname}`);

    let result;
    try {
      await sleep(
        FIRST_DELAY_MIN + Math.random() * (FIRST_DELAY_MAX - FIRST_DELAY_MIN)
      );
      dismissOverlays();

      if (loginWall()) {
        result = { ok: false, reason: "login_atau_verifikasi_instagram" };
      } else if (pageUnavailable()) {
        result = { ok: false, reason: "halaman_tidak_tersedia" };
      } else {
        await sleep(400 + Math.random() * 800);
        result =
          task.action === "FOLLOW" ? await clickFollow() : await clickLike();
      }
    } catch (err) {
      result = { ok: false, reason: err?.message || "kesalahan_otomatisasi" };
    }

    autoBusy = false;

    if (result.ok) {
      el.hint.textContent =
        task.action === "FOLLOW"
          ? "Follow berhasil diklik. Menunggu bot melapor..."
          : "Like berhasil diklik. Menunggu bot melapor...";
      debugLog("success", `Aksi ${task.action} berhasil, laporan lewat bot Termux`);
      await sendResult(result);
      return;
    }

    lastFailure = { key: String(task.dbId), reason: result.reason };
    debugLog(
      "error",
      `Gagal ${task.action}: ${result.reason} • ${JSON.stringify(result.diag || {})}`
    );

    // Halaman target sudah tidak ada: tidak ada gunanya menunggu atau
    // mengulang. Langsung tandai gagal supaya bot tidak menunggu timeout.
    if (result.reason === "halaman_tidak_tersedia") {
      setStatus("❌ Halaman target tidak tersedia", "err");
      await sendResult(result);
      return;
    }

    renderTask(task);
  }

  async function sendResult(result) {
    const failed = !result.ok;
    const res = await send({
      type: "queueResult",
      ok: Boolean(result.ok),
      reason: result.reason || null,
    });

    if (res?.ok) {
      showFinished(
        !failed,
        failed
          ? "❌ Task ditandai gagal"
          : "✅ Aksi selesai — menunggu bot melapor"
      );
      return;
    }

    const reason = res?.error || result.reason || "gagal";
    showFinished(false, `❌ ${reason}`);
  }

  async function maybeRun(task) {
    if (!task) {
      runKey = null;
      return;
    }
    if (task.source !== "supabase") return;
    if (task.syncing || task.reportPending) return;

    const key = String(task.dbId);
    if (lastFailure && lastFailure.key !== key) lastFailure = null;
    if (runKey === key) return;
    if (!isTargetPage(task.url)) return;

    const { settings } = await chrome.storage.local.get("settings");
    if (settings && settings.autoClick === false) {
      setStatus("Auto-klik nonaktif. Lakukan manual lalu tandai selesai.");
      if (el.auto.style.display !== "none") el.auto.textContent = "⚡ Auto-klik sekarang";
      return;
    }

    runKey = key;
    await runAutomation(task);
  }

  /* ----------------------------- events ------------------------------- */

  el.open.addEventListener("click", (event) => {
    event.preventDefault();
    if (!current) return;
    window.location.assign(current.url);
  });

  el.auto.addEventListener("click", () => {
    if (!current || autoBusy) return;
    if (!isTargetPage(current.url)) {
      window.location.assign(current.url);
      return;
    }
    lastFailure = null;
    runKey = String(current.dbId);
    void runAutomation(current);
  });

  el.fail.addEventListener("click", async () => {
    if (!current || autoBusy) return;
    const task = current;

    el.fail.disabled = true;
    el.report.disabled = true;
    el.auto.disabled = true;
    el.fail.textContent = "Mengirim...";
    setStatus("Menandai task gagal...");

    const res = await send({
      type: "queueResult",
      ok: false,
      reason: failureFor(task) || "gagal_manual",
    });

    if (res?.ok) {
      showFinished(false, "❌ Task ditandai gagal");
    } else {
      showFinished(false, `❌ ${res?.error || "Gagal menyimpan status"}`);
    }
  });

  el.report.addEventListener("click", async () => {
    if (!current || autoBusy) return;

    el.report.disabled = true;
    el.report.textContent = "Menyimpan...";
    setStatus("Menandai task selesai...");

    // Laporan ke PR.Social dikirim bot Termux. Di sini cukup tandai
    // aksi Instagram sudah beres.
    const res = await send({ type: "queueResult", ok: true });

    if (res?.ok) {
      setStatus("✅ Aksi selesai — menunggu bot melapor", "ok");
      el.report.textContent = "Selesai";
      finishedUntil = Date.now() + 4000;
      setTimeout(() => card.classList.add("hidden"), 4200);
    } else {
      setStatus(`❌ ${res?.error || "Gagal menyimpan status"}`, "err");
      el.report.disabled = false;
      el.report.textContent = "Coba lagi";
    }
  });

  el.collapse.addEventListener("click", () => {
    card.classList.toggle("collapsed");
    el.collapse.textContent = card.classList.contains("collapsed") ? "▴" : "▾";
  });

  /* ---------------------------- bootstrap ----------------------------- */

  chrome.storage.local.get(["task", "settings"], (data) => {
    const settings = data?.settings || {};
    if (settings.autoClick === false) setStatus("Auto-klik nonaktif.");
    renderTask(data?.task || null);
    void maybeRun(data?.task || null);
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local" || !changes.task) return;
    const task = changes.task.newValue || null;
    renderTask(task);
    void maybeRun(task);
  });

  // Detak jantung: men-trigger polling antrean Supabase di background
  // dan menjaga service worker tetap hidup selama tab kerja terbuka.
  setInterval(async () => {
    const res = await send({ type: "workerHeartbeat" });
    if (res?.task) void maybeRun(res.task);
  }, HEARTBEAT_MS);

  setInterval(updateTargetState, 1500);
})();
