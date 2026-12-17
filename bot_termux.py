#!/usr/bin/env python3
"""
PR.Social Worker — Termux (Otak / Pengambil Task)
=================================================

Alur:
  1. Poll API PR.Social  -> cek status akun + ambil order (LIKE/FOLLOW).
  2. Insert order ke Supabase (tabel `tasks`, status `pending`).
  3. Extension mengerjakan like/follow, lalu menandai baris jadi
     `done` + `error='awaiting_report'`.
  4. Bot mengirim laporan ke PR.Social (order_id sebagai angka) dan
     menandai baris `done` + reward, atau `failed`.
  5. Kalau task gagal/link mati: lepas penugasan lewat /cancel (link rusak)
     atau /ignore (task lain), tanpa melaporkan selesai. Jeda 5-15 detik,
     lalu ambil order berikutnya.
  6. Jeda 60-90 detik setelah task selesai, lalu ambil order berikutnya.

Extension Chrome hanya mengerjakan like/follow. Semua laporan ke
PR.Social dikirim bot ini lewat Termux.

Konfigurasi lewat environment variable (disarankan) atau edit bagian
KONFIGURASI di bawah:

  export PR_TOKEN=""
  export PR_IG_USER=""
  export SUPABASE_URL=""
  export SUPABASE_KEY=""   # anon/public key

Jalankan:  python bot_termux.py
"""

import json
import os
import random
import sys
import time
from datetime import datetime, timezone
from urllib.parse import quote, urlparse

import requests

# ======================= KONFIGURASI =======================
TOKEN = os.environ.get("PR_TOKEN", "")
IG_USER = os.environ.get("PR_IG_USER", "")
SUPABASE_URL = os.environ.get("SUPABASE_URL", "")
SUPABASE_KEY = os.environ.get("SUPABASE_KEY", "")

def env_int(name, default):
    try:
        return int(os.environ.get(name, default))
    except (TypeError, ValueError):
        return default


POLL_MIN = env_int("PR_POLL_MIN", 60)
POLL_MAX = max(POLL_MIN, env_int("PR_POLL_MAX", 90))
MONITOR_INTERVAL = 3             # interval cek status task di Supabase
MONITOR_TIMEOUT = 600            # batas tunggu extension (detik)
STALE_PROCESSING = 600           # task 'processing' dianggap macet setelah 10 menit
AWAIT_REPORT = "awaiting_report"  # penanda di kolom error: aksi selesai, belum dilaporkan
AWAIT_REPORT_RETRY = 300         # jeda sebelum mencoba lapor ulang (detik)
TEST_ORDER_PREFIX = "9999"       # order_id tes manual, jangan pernah dilaporkan

FLOOD_MAX_WAIT = 1800            # batas maksimal menunggu flood (detik)
CONFIRM_TTL = 900                # status akun di-cache, kurangi request confirm
ORDER_SKIP_BASE = 300            # jeda awal order yang gagal (detik)
ORDER_SKIP_MAX = 1800            # batas jeda per order (detik)
DEAD_RECHECK = env_int("PR_DEAD_RECHECK", 300)   # recheck pertama order mati
DEAD_RECHECK_MAX = max(
    DEAD_RECHECK, env_int("PR_DEAD_RECHECK_MAX", 900)
)                                               # batas recheck order mati
DEAD_ORDER_TTL = 7 * 24 * 3600   # ingat order mati selama 7 hari
RELEASE_DELAY_MIN = 5            # jeda singkat setelah order dilepas
RELEASE_DELAY_MAX = 15
ORDER_MAX_ATTEMPTS = 2           # percobaan ulang untuk error sementara
EMPTY_ERRORS = ("empty", "no_order", "no_orders")

# Link/halaman yang sudah tidak ada. Order ini tidak boleh diklik ulang
# dan tidak boleh dilaporkan sebagai selesai.
DEAD_ERRORS = {
    "halaman_tidak_tersedia",
    "akun_tidak_tersedia",
    "postingan_tidak_tersedia",
    "konten_tidak_tersedia",
}

# Error yang tidak ada gunanya diulang: halaman/akun/postingan hilang,
# laporan ditolak PR.Social, atau task yang dilewati manual.
TERMINAL_ERRORS = {
    "halaman_tidak_tersedia",
    "akun_tidak_tersedia",
    "postingan_tidak_tersedia",
    "konten_tidak_tersedia",
    "order_not_taken",
    "order_already_taken",
    "already_reported",
    "sudah_dilaporkan",
    "ditolak",
    "tes_bukan_order_pr",
    "dilewati_manual",
    "sudah_selesai",
    "tidak_terbaca",
    "link_tidak_valid",
}

# Perlu tindakan manual (login/verifikasi IG). Jangan diulang cepat, tapi
# tetap dicoba lagi setelah pengguna beresin login — jangan dikunci permanen.
MANUAL_ERRORS = {
    "login_atau_verifikasi_instagram",
}

# Error yang berarti penugasan sudah tidak dipegang akun ini (sudah selesai,
# kedaluwarsa, atau sudah dilepas). Tidak perlu memanggil /cancel / /ignore.
ALREADY_RELEASED_ERRORS = {
    "order_not_taken",
    "order_already_taken",
    "completion_not_registered",
    "already_reported",
    "sudah_dilaporkan",
    "sudah_selesai",
    "tes_bukan_order_pr",
}

# Error sementara yang masih boleh dicoba ulang beberapa kali.
RETRYABLE_ERRORS = {
    "tombol_follow_tidak_ditemukan",
    "tombol_like_tidak_ditemukan",
    "follow_tidak_terverifikasi",
    "like_tidak_terverifikasi",
    "timeout",
    "timeout_lokal",
    "tab_ditutup",
    "stale_timeout",
    "kesalahan_otomatisasi",
    "koneksi_putus",
}

# State kecil disimpan di samping script supaya jeda flood / order yang
# dilewati tidak hilang saat bot di-restart (penyebab spam request).
STATE_FILE = os.path.join(
    os.path.dirname(os.path.abspath(__file__)), ".prsocial_state.json"
)
LOCK_FILE = os.path.join(
    os.path.dirname(os.path.abspath(__file__)), ".prsocial.lock"
)
# ==========================================================

BASE_URL = "https://api.pr.social/api/v1"


def now_iso():
    return datetime.now(timezone.utc).isoformat()


def log(message):
    print(f"[{time.strftime('%H:%M:%S')}] {message}", flush=True)


# --------------------------- state lokal ---------------------------

def load_state():
    try:
        with open(STATE_FILE, "r", encoding="utf-8") as handle:
            data = json.load(handle)
            return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def save_state(state):
    """Tulis state secara atomik supaya tidak korup kalau bot dimatikan."""
    tmp = STATE_FILE + ".tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as handle:
            json.dump(state, handle)
        os.replace(tmp, STATE_FILE)
    except OSError as exc:
        log(f"⚠️ Gagal menyimpan state: {exc}")
        try:
            os.remove(tmp)
        except OSError:
            pass


def _pid_alive(pid):
    """Cek proses masih hidup, tanpa tergantung permission os.kill."""
    if pid <= 0:
        return False
    if os.path.isdir(f"/proc/{pid}"):
        return True
    try:
        os.kill(pid, 0)
        return True
    except PermissionError:
        return True
    except OSError:
        return False


def acquire_lock():
    """Cegah dua instance bot berjalan bersamaan (penyebab flood)."""
    try:
        with open(LOCK_FILE, "r", encoding="utf-8") as handle:
            other = int((handle.read() or "0").strip())
    except (OSError, ValueError):
        other = 0

    if other and other != os.getpid() and _pid_alive(other):
        return False, other

    try:
        with open(LOCK_FILE, "w", encoding="utf-8") as handle:
            handle.write(str(os.getpid()))
    except OSError as exc:
        log(f"⚠️ Gagal menulis lock: {exc}")
    return True, os.getpid()


def release_lock():
    try:
        with open(LOCK_FILE, "r", encoding="utf-8") as handle:
            owner = int((handle.read() or "0").strip())
        if owner == os.getpid():
            os.remove(LOCK_FILE)
    except (OSError, ValueError):
        pass


def order_entry(state, order_id):
    """Data percobaan per order (untuk backoff, bukan untuk laporan)."""
    orders = state.setdefault("orders", {})
    key = str(order_id)
    entry = orders.get(key)
    if not isinstance(entry, dict):
        entry = {"attempts": 0, "until": 0, "reason": None}
        orders[key] = entry
    return entry


def clear_order_entry(state, order_id):
    orders = state.get("orders") or {}
    if orders.pop(str(order_id), None) is not None:
        save_state(state)


def _dead_entry(value):
    """Ambil (timestamp, reason) dari entri dead_orders lama/baru."""
    if isinstance(value, dict):
        return float(value.get("at") or 0), value.get("reason")
    try:
        return float(value), None
    except (TypeError, ValueError):
        return 0.0, None


def dead_order_reason(state, order_id):
    """Alasan kalau order sudah diketahui mati, selain itu None."""
    dead = state.get("dead_orders") or {}
    key = str(order_id)
    if key not in dead:
        return None

    stamp, reason = _dead_entry(dead.get(key))
    if not stamp or time.time() - stamp > DEAD_ORDER_TTL:
        dead.pop(key, None)
        state["dead_orders"] = dead
        save_state(state)
        return None

    return reason or "halaman_tidak_tersedia"


def dead_order_entry(state, order_id):
    """Entri dead_orders (timestamp, alasan, jumlah recheck)."""
    dead = state.setdefault("dead_orders", {})
    key = str(order_id)
    entry = dead.get(key)
    if not isinstance(entry, dict):
        entry = {"at": time.time(), "reason": None, "checks": 0}
        dead[key] = entry
    entry.setdefault("at", time.time())
    entry.setdefault("reason", None)
    entry.setdefault("checks", 0)
    return entry


def mark_dead_order(state, order_id, reason):
    """Simpan order mati supaya tidak pernah diklik/dilaporkan lagi."""
    dead = state.setdefault("dead_orders", {})
    now = time.time()

    # Buang entri lama supaya file state tidak membengkak.
    for key in list(dead):
        stamp, _ = _dead_entry(dead[key])
        if not stamp or now - stamp > DEAD_ORDER_TTL:
            dead.pop(key, None)

    entry = dead.get(str(order_id))
    if not isinstance(entry, dict):
        entry = {"at": now, "reason": reason, "checks": 0}
    entry["at"] = now
    entry["reason"] = reason
    dead[str(order_id)] = entry
    save_state(state)


def note_order_failure(state, order_id, reason):
    """Catat kegagalan dan hitung jeda sebelum order itu dicoba lagi."""
    entry = order_entry(state, order_id)
    entry["attempts"] = int(entry.get("attempts") or 0) + 1
    entry["reason"] = reason

    if reason in TERMINAL_ERRORS:
        base = ORDER_SKIP_BASE * 3
    elif reason in MANUAL_ERRORS:
        base = ORDER_SKIP_BASE * 2
    elif reason in RETRYABLE_ERRORS:
        base = ORDER_SKIP_BASE
    else:
        base = ORDER_SKIP_BASE * 2

    seconds = min(base * (2 ** (entry["attempts"] - 1)), ORDER_SKIP_MAX)
    entry["until"] = time.time() + seconds
    save_state(state)
    return int(seconds)


def skip_remaining(state):
    """Sisa waktu jeda order yang sedang dilewati (0 kalau tidak ada)."""
    until = float(state.get("skip_until") or 0)
    if not until:
        return 0
    remaining = until - time.time()
    if remaining <= 0:
        state.pop("skip_until", None)
        state.pop("skip_order_id", None)
        save_state(state)
        return 0
    return remaining


def apply_skip(state, order_id, reason):
    """Lewati order bermasalah dengan jeda bertingkat, lalu kembalikan jeda."""
    seconds = note_order_failure(state, order_id, reason)
    state["skip_order_id"] = str(order_id)
    state["skip_until"] = time.time() + seconds
    save_state(state)
    log(
        f"⏭️ Order #{order_id} dilewati {seconds / 60:.1f} menit "
        f"({reason})."
    )
    return seconds


def apply_dead_skip(state, order_id, reason):
    """Order mati: jangan dikerjakan; recheck makin lama kalau ID sama terus.

    Recheck: 5 menit → 10 menit → 15 menit (maksimal). Ini penting supaya
    `getOrder` tidak dipanggil tiap 5 menit terus saat PR.Social masih
    mengembalikan order mati yang sama (memicu flood).
    """
    entry = dead_order_entry(state, order_id)
    entry["checks"] = int(entry.get("checks") or 0) + 1
    checks = entry["checks"]
    mark_dead_order(state, order_id, reason)

    seconds = min(DEAD_RECHECK * (2 ** (checks - 1)), DEAD_RECHECK_MAX)
    state["skip_order_id"] = str(order_id)
    state["skip_until"] = time.time() + seconds
    save_state(state)
    log(
        f"⏭️ Order #{order_id} link mati ({reason}), "
        f"cek task lain dalam {seconds / 60:.0f} menit "
        f"(recheck ke-{checks})."
    )
    return seconds


def wait_for_flood(seconds, where, state):
    """Hormati retry_after dari PR.Social dan simpan supaya restart tidak spam."""
    wait = int(seconds or 60)
    wait = max(30, min(wait, FLOOD_MAX_WAIT))
    state["flood_until"] = time.time() + wait
    save_state(state)
    log(f"⚠️ Flood {where}, tunggu {wait}s...")
    time.sleep(wait)
    state.pop("flood_until", None)
    save_state(state)


def resume_pending_flood(state):
    """Kalau bot di-restart saat masih kena flood, jangan langsung request."""
    until = float(state.get("flood_until") or 0)
    remaining = until - time.time()
    if remaining <= 0:
        if until:
            state.pop("flood_until", None)
            save_state(state)
        return
    log(f"⏳ Masih dalam jeda flood, tunggu {int(remaining)}s...")
    time.sleep(remaining)
    state.pop("flood_until", None)
    save_state(state)


def pr_api(endpoint, method="GET", body=None, retries=3):
    """Request ke API PR.Social.

    HTTP 429 dianggap flood (baca retry_after), 4xx lain tidak diulang,
    dan hanya gangguan jaringan / 5xx yang dicoba ulang.
    """
    sep = "&" if "?" in endpoint else "?"
    url = f"{BASE_URL}/{endpoint}{sep}api_token={TOKEN}"

    for attempt in range(1, retries + 1):
        try:
            if method == "GET":
                response = requests.get(url, timeout=20)
            else:
                response = requests.post(url, json=body, timeout=20)
        except Exception as exc:
            if attempt < retries:
                log(f"⚠️ Koneksi PR.Social gagal ({exc}), retry {attempt}/{retries}...")
                time.sleep(5)
                continue
            return {"error": "koneksi_putus"}

        status = getattr(response, "status_code", 200)
        try:
            data = response.json()
        except ValueError:
            data = None

        if status == 429:
            retry_after = None
            if isinstance(data, dict):
                retry_after = data.get("retry_after")
            if retry_after is None:
                headers = getattr(response, "headers", None) or {}
                retry_after = headers.get("Retry-After")
            return {"error": "flood", "retry_after": retry_after or 60}

        if status >= 500:
            if attempt < retries:
                log(
                    f"⚠️ PR.Social HTTP {status}, "
                    f"retry {attempt}/{retries}..."
                )
                time.sleep(5)
                continue
            return {"error": f"http_{status}"}

        if isinstance(data, dict):
            return data

        if status >= 400:
            return {"error": f"http_{status}"}

        return {"error": "respons_tidak_valid"}


def _order_id_int(order_id):
    try:
        return int(str(order_id).strip())
    except (TypeError, ValueError):
        return None


def release_order(order_id, kind="ignore"):
    """/cancel untuk link rusak, /ignore untuk task lain yang tidak selesai.

    Keduanya melepas penugasan aktif tanpa melaporkan order sebagai selesai.
    """
    oid = _order_id_int(order_id)
    if oid is None:
        return {"status": "error", "error": "order_id_invalid"}

    endpoint = "cancel" if kind == "cancel" else "ignore"
    result = pr_api(
        f"{endpoint}?order_id={oid}&account_identity={quote(str(IG_USER), safe='')}"
    )

    error = result.get("error")
    if error in ALREADY_RELEASED_ERRORS:
        return {"status": "already", "error": error}
    if error == "flood":
        return {"status": "flood", "retry_after": result.get("retry_after")}
    if error:
        return {
            "status": "error",
            "error": error,
            "retry_after": result.get("retry_after"),
        }
    if result.get("ok") is False:
        return {"status": "error", "error": "ditolak"}
    return {"status": "released"}


def release_assignment(order_id, kind, state):
    """Lepas penugasan PR.Social; True kalau sudah tidak dipegang akun ini.

    Kalau PR.Social membalas flood, tunggu retry_after lalu coba sekali lagi.
    """
    oid = _order_id_int(order_id)
    if oid is None:
        log(f"⚠️ Tidak bisa melepas order dengan ID tidak valid: {order_id!r}")
        return False
    if is_test_order(oid):
        log(f"🧪 Order #{oid} adalah order tes, tidak perlu dilepas.")
        return True

    endpoint = "cancel" if kind == "cancel" else "ignore"
    result = {"status": "error", "error": "gagal_melepas"}
    for attempt in range(1, 3):
        result = release_order(oid, endpoint)
        status = result.get("status")

        if status == "released":
            log(f"↩️ Order #{oid} dilepas via /{endpoint} (tanpa laporan selesai).")
            clear_order_entry(state, oid)
            if str(state.get("skip_order_id") or "") == str(oid):
                state.pop("skip_order_id", None)
                state.pop("skip_until", None)
                save_state(state)
            return True

        if status == "already":
            log(f"ℹ️ Order #{oid} sudah dilepas dari akun ini ({result.get('error')}).")
            clear_order_entry(state, oid)
            return True

        if status == "flood" and attempt < 2:
            wait_for_flood(
                result.get("retry_after"),
                f"saat /{endpoint} order #{oid}",
                state,
            )
            continue

        log(
            f"⚠️ Gagal melepas order #{oid} via /{endpoint}: "
            f"{result.get('error') or status}"
        )
        return False
    return False


def release_kind(reason):
    """Tentukan endpoint pelepasan berdasarkan alasan kegagalan task."""
    if reason in DEAD_ERRORS or reason == "link_tidak_valid":
        return "cancel"
    return "ignore"


def sb_headers(prefer=None):
    headers = {
        "apikey": SUPABASE_KEY,
        "Authorization": f"Bearer {SUPABASE_KEY}",
        "Content-Type": "application/json",
    }
    if prefer:
        headers["Prefer"] = prefer
    return headers


def sb(method, path, body=None, prefer=None, retries=3):
    """Request REST ke Supabase. Hasil dict berisi __error jika gagal."""
    url = f"{SUPABASE_URL.rstrip('/')}/rest/v1/{path}"

    for attempt in range(1, retries + 1):
        try:
            response = requests.request(
                method, url, headers=sb_headers(prefer), json=body, timeout=20
            )
            if response.status_code >= 400:
                try:
                    detail = response.json()
                except ValueError:
                    detail = response.text
                return {"__status": response.status_code, "__error": detail}
            return response.json() if response.text else None
        except Exception as exc:
            if attempt < retries:
                log(f"⚠️ Koneksi Supabase gagal ({exc}), retry {attempt}/{retries}...")
                time.sleep(3)
            else:
                return {"__status": 0, "__error": str(exc)}


def validate_config():
    problems = []
    if not SUPABASE_URL.startswith("http") or "xxxx.supabase.co" in SUPABASE_URL:
        problems.append("SUPABASE_URL belum diisi")
    if not SUPABASE_KEY:
        problems.append("SUPABASE_KEY belum diisi")
    if not TOKEN.startswith("prsa_"):
        problems.append("PR_TOKEN belum diisi")
    if not IG_USER:
        problems.append("PR_IG_USER belum diisi")

    if problems:
        print("❌ Konfigurasi belum lengkap:")
        for problem in problems:
            print(f"   - {problem}")
        print("\nSet environment variable atau edit bagian KONFIGURASI di file ini.")
        print("Contoh:")
        print('  export SUPABASE_URL="https://abcdefgh.supabase.co"')
        print('  export SUPABASE_KEY="eyJhbGciOi..."')
        sys.exit(1)


def find_waiting_task():
    """Ambil task yang perlu dikerjakan atau perlu dilaporkan.

    Selain task baru (`pending`) dan yang sedang dikerjakan (`processing`),
    ikut diambil task `done` bertanda `awaiting_report`: aksinya sudah
    selesai di Instagram tapi laporannya belum terkirim ke PR.Social.
    """
    rows = sb(
        "GET",
        "tasks?or=(status.in.(pending,processing),"
        f"and(status.eq.done,error.eq.{AWAIT_REPORT}))"
        "&order=created_at.asc&limit=1"
        "&select=id,order_id,url,action,status,account,claimed_at,updated_at,error",
    )
    if isinstance(rows, dict) and rows.get("__error"):
        log(f"⚠️ Gagal baca antrean Supabase: {rows['__error']}")
        return None
    return rows[0] if rows else None


def reset_if_stale(row, state):
    """Task 'processing' yang tidak pernah selesai ditandai failed agar tidak macet."""
    if row.get("status") != "processing":
        return False

    stamp = row.get("claimed_at") or row.get("updated_at")
    if not stamp:
        return False

    try:
        claimed = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
    except ValueError:
        return False

    age = (datetime.now(timezone.utc) - claimed).total_seconds()
    if age < STALE_PROCESSING:
        return False

    log(f"♻️ Task {row['action']} #{row['order_id']} macet {int(age)}s, tandai failed.")
    sb(
        "PATCH",
        f"tasks?id=eq.{row['id']}",
        {"status": "failed", "error": "stale_timeout", "finished_at": now_iso()},
    )
    order_id = row.get("order_id")
    if not release_assignment(order_id, "ignore", state):
        apply_skip(state, order_id or "-", "stale_timeout")
    return True


def report_order(row):
    """Kirim laporan ke PR.Social setelah aksi Instagram selesai.

    order_id WAJIB dikirim sebagai angka; PR.Social membalas
    `order_not_taken` kalau dikirim sebagai string.
    """
    order_id = row.get("order_id")
    try:
        order_id = int(str(order_id).strip())
    except (TypeError, ValueError):
        pass

    result = pr_api(
        "report",
        method="POST",
        body={"reports": [{"order_id": order_id, "account": IG_USER}]},
    )

    if result.get("error"):
        return {
            "ok": False,
            "error": result["error"],
            "retry_after": result.get("retry_after"),
        }

    first = (result.get("results") or [{}])[0] or {}
    if first.get("error"):
        return {
            "ok": False,
            "error": first["error"],
            "retry_after": first.get("retry_after"),
        }
    if first.get("ok") is False:
        return {"ok": False, "error": first.get("error") or "ditolak"}

    return {
        "ok": True,
        "reward": first.get("reward") or 0,
        "status": first.get("status") or "done",
    }


def enqueue_order(order, action, state):
    """Masukkan order ke antrean Supabase.

    Kalau order sudah ada (409), jangan asal mengembalikan baris lama:
    baris `failed` yang dikembalikan apa adanya membuat bot memantau task
    yang sudah gagal dan mengulang order yang sama terus-menerus (memicu
    flood). Di sini baris lama diperiksa dulu.
    """
    order_id = order["id"]

    known_dead = dead_order_reason(state, order_id)
    if known_dead:
        log(f"⏭️ Order #{order_id} sudah diketahui mati ({known_dead}).")
        return {"status": "skip", "reason": known_dead}

    payload = {
        "order_id": str(order_id),
        "url": order["url"],
        "action": action,
        "account": IG_USER,
        "status": "pending",
    }
    rows = sb("POST", "tasks", payload, prefer="return=representation")

    if isinstance(rows, dict) and rows.get("__status") == 409:
        existing = sb(
            "GET",
            f"tasks?order_id=eq.{order_id}"
            "&select=id,order_id,url,action,status,account,claimed_at,updated_at,error",
        )
        if not (isinstance(existing, list) and existing):
            log(f"⚠️ Task #{order_id} sudah ada tapi tidak bisa dibaca.")
            return {"status": "skip", "reason": "tidak_terbaca"}

        row = existing[0]
        status = row.get("status")
        error = row.get("error")

        if status in ("pending", "processing") or (
            status == "done" and error == AWAIT_REPORT
        ):
            log(f"ℹ️ Task #{order_id} sudah ada di antrean, lanjut pantau.")
            return {"status": "task", "row": row}

        if status == "done":
            log(f"✅ Task #{order_id} sudah selesai sebelumnya.")
            return {"status": "skip", "reason": "sudah_selesai"}

        # failed / skipped: ulangi hanya untuk gangguan sementara, dan
        # hanya beberapa kali. Error permanen (link mati, laporan ditolak)
        # langsung dilewati.
        entry = order_entry(state, order_id)
        attempts = int(entry.get("attempts") or 0)
        reason = error or status or "gagal"
        retry_allowed = reason not in TERMINAL_ERRORS and (
            reason in MANUAL_ERRORS or attempts < ORDER_MAX_ATTEMPTS
        )
        if not retry_allowed:
            log(
                f"⏭️ Task #{order_id} sebelumnya gagal ({reason}), "
                "tidak diulang."
            )
            return {"status": "skip", "reason": reason}

        reset = sb(
            "PATCH",
            f"tasks?id=eq.{row['id']}",
            {
                "status": "pending",
                "error": None,
                "worker": None,
                "claimed_at": None,
                "finished_at": None,
            },
            prefer="return=representation",
        )
        if isinstance(reset, dict) and reset.get("__error"):
            log(f"⚠️ Gagal mengulang task #{order_id}: {reset['__error']}")
            return {"status": "skip", "reason": reason}

        log(f"🔁 Task #{order_id} diulang (percobaan {attempts + 1}).")
        if isinstance(reset, list) and reset:
            row = reset[0]
        else:
            row = {**row, "status": "pending", "error": None}
        return {"status": "task", "row": row}

    if isinstance(rows, dict) and rows.get("__error"):
        log(f"❌ Gagal insert ke Supabase: {rows['__error']}")
        return {"status": "error"}

    if not rows:
        return {"status": "error"}

    return {"status": "task", "row": rows[0]}


def handle_pr_error(result, where, state):
    """Terjemahkan error PR.Social menjadi aksi (tidur / lanjut).

    Semua tidur dilakukan di sini. Pemanggil tidak perlu menambah jeda
    acak lagi setelah flood, supaya `retry_after` tidak dobel.
    """
    error = result.get("error")

    if error == "flood":
        wait_for_flood(result.get("retry_after"), f"saat {where}", state)
        return {"status": "wait"}

    if error == "account_paused":
        wait = int(result.get("retry_after") or 900)
        reason = result.get("reason") or "tidak diketahui"
        # Jangan spam API saat dijeda: cek bertahap, maksimal 15 menit.
        nap = min(max(wait, 60), 900)
        log(
            f"⏸️ Akun dijeda PR.Social (alasan: {reason}). "
            f"Sisa ±{max(wait // 60, 1)} menit, cek lagi dalam {nap}s."
        )
        time.sleep(nap)
        return {"status": "wait"}

    if error in EMPTY_ERRORS:
        log("📭 Belum ada task dari PR.Social.")
        return {"status": "none"}

    log(f"❌ Gagal {where}: {error}")
    return {"status": "none"}


def is_instagram_url(url):
    """True untuk link Instagram yang masuk akal (profil/postingan/reel)."""
    try:
        parsed = urlparse(str(url or "").strip())
    except ValueError:
        return False
    host = (parsed.hostname or "").lower()
    if parsed.scheme not in ("http", "https"):
        return False
    return host == "instagram.com" or host.endswith(".instagram.com")


def fetch_order(state):
    """Cek status akun lalu ambil order dari PR.Social."""
    account_state = None
    checked = float(state.get("account_checked") or 0)
    cached = state.get("account_state")
    if cached and time.time() - checked < CONFIRM_TTL:
        account_state = str(cached).lower()
        log(f"Status akun: {account_state.upper()} (cache)")
    else:
        confirm = pr_api(f"accounts/confirm?usernames={IG_USER}")
        if confirm.get("error"):
            return handle_pr_error(confirm, "cek akun", state)

        accounts = confirm.get("accounts") or [{}]
        account_state = str(accounts[0].get("state", "unknown")).lower()
        state["account_state"] = account_state
        state["account_checked"] = time.time()
        save_state(state)
        log(f"Status akun: {account_state.upper()}")

    if account_state == "checking":
        log("⏳ Like kamu sedang direview sistem. Tunggu task berikutnya...")
        return {"status": "none"}

    action = "FOLLOW" if account_state == "confirmed" else "LIKE"
    service_id = 1 if action == "FOLLOW" else 2

    order = pr_api(f"getOrder?service_id={service_id}&account_identity={IG_USER}")

    # Akun confirmed tapi tidak ada order FOLLOW -> coba LIKE.
    # Jangan fallback saat flood / akun dijeda: itu hanya menambah request
    # dan membuat flood makin panjang.
    if action == "FOLLOW" and (order.get("error") or not order.get("response")):
        error = order.get("error")
        if not error or error in EMPTY_ERRORS:
            action = "LIKE"
            order = pr_api(f"getOrder?service_id=2&account_identity={IG_USER}")

    if order.get("error"):
        return handle_pr_error(order, "ambil order", state)

    response = order.get("response")
    if not response or not response.get("id"):
        log("📭 Belum ada task dari PR.Social.")
        return {"status": "none"}

    if not is_instagram_url(response.get("url")):
        log(
            f"❌ Link order #{response.get('id')} tidak valid: "
            f"{response.get('url')!r}, dilewati."
        )
        return {
            "status": "invalid_order",
            "order_id": response.get("id"),
            "reason": "link_tidak_valid",
        }

    return {"status": "order", "order": response, "action": action}


def patch_task(task_id, body, retries=3):
    """Update satu baris task, ulangi kalau Supabase sedang bermasalah."""
    result = None
    for attempt in range(1, retries + 1):
        result = sb("PATCH", f"tasks?id=eq.{task_id}", body)
        if not (isinstance(result, dict) and result.get("__error")):
            return True
        if attempt < retries:
            time.sleep(3)
    log(f"⚠️ Gagal update task {task_id}: {result.get('__error')}")
    return False


def is_test_order(order_id):
    """True untuk order_id tes buatan sendiri.

    ID asli PR.Social saat ini 7 digit (mis. 4143275). ID tes yang kita pakai
    9 digit dan berawalan 9999 (mis. 999900010). Order tes tidak boleh
    dilaporkan: PR.Social akan membalas `order_not_taken` dan itu menambah
    hitungan penolakan akun.
    """
    text = str(order_id if order_id is not None else "").strip()
    return len(text) >= 9 and text.startswith(TEST_ORDER_PREFIX)


def send_report(task_id, label, row):
    """Kirim laporan PR.Social untuk task yang aksinya sudah selesai."""
    if is_test_order(row.get("order_id")):
        log(f"🧪 {label} adalah order tes, tidak dilaporkan ke PR.Social.")
        patch_task(
            task_id,
            {
                "status": "failed",
                "error": "tes_bukan_order_pr",
                "finished_at": now_iso(),
            },
        )
        return {"status": "failed", "error": "tes_bukan_order_pr"}

    log(f"📨 Aksi {label} selesai, mengirim laporan ke PR.Social...")

    result = {"ok": False, "error": "koneksi_putus"}
    for attempt in range(1, 4):
        result = report_order(row)
        if result.get("ok"):
            break
        err = str(result.get("error") or "")
        # Flood jangan diulang cepat: biarkan main loop menunggu retry_after
        # penuh. Hanya gangguan jaringan / 5xx yang layak dicoba langsung.
        retryable = err == "koneksi_putus" or err.startswith("http_5")
        if not retryable or attempt == 3:
            break
        wait = 5
        try:
            hint = float(result.get("retry_after") or 0)
            if hint > wait:
                wait = min(hint, 30)
        except (TypeError, ValueError):
            pass
        log(f"⚠️ Lapor gagal ({err}), coba lagi {attempt}/3...")
        time.sleep(wait)

    if result.get("ok"):
        reward = float(result.get("reward") or 0)
        patch_task(
            task_id,
            {
                "status": "done",
                "reward": reward,
                "error": None,
                "finished_at": now_iso(),
            },
        )
        server = result.get("status") or "-"
        log(f"✅ Laporan diterima! Reward ${reward:.4f} ({server})")
        return {"status": "done", "reward": reward}

    error = result.get("error") or "gagal_lapor"
    # Gangguan sementara: biarkan baris tetap bertanda awaiting_report,
    # jangan dibuang. Bot akan mencoba lagi beberapa menit kemudian.
    if (
        error in ("koneksi_putus", "flood", "account_paused")
        or error.startswith("http_5")
    ):
        log(f"⏳ Laporan ditunda ({error}), dicoba lagi nanti.")
        return {
            "status": AWAIT_REPORT,
            "error": error,
            "retry_after": result.get("retry_after"),
        }

    patch_task(
        task_id,
        {"status": "failed", "error": error, "finished_at": now_iso()},
    )
    log(f"❌ Laporan ditolak: {error}")
    return {"status": "failed", "error": error}


def monitor_task(row):
    """Pantau satu task sampai aksi selesai, lalu laporkan ke PR.Social."""
    task_id = row["id"]
    label = f"{row['action']} #{row['order_id']}"
    last_status = row.get("status", "pending")

    log(f"👀 Memantau {label}")
    log(f"   {row['url']}")

    started = time.time()
    while True:
        rows = sb("GET", f"tasks?id=eq.{task_id}&select=status,reward,error")

        if isinstance(rows, dict) and rows.get("__error"):
            log(f"⚠️ Gagal cek status: {rows['__error']}")
        elif rows:
            current = rows[0]
            status = current.get("status")

            if status != last_status:
                log(f"   status: {last_status} → {status}")
                last_status = status

            if status == "failed":
                log(f"❌ Gagal: {current.get('error') or 'tanpa alasan'}")
                return current

            if status == "done":
                # Extension menandai aksi selesai dengan error=awaiting_report.
                if (current.get("error") or "") == AWAIT_REPORT:
                    return send_report(task_id, label, row)
                reward = float(current.get("reward") or 0)
                log(f"✅ Selesai! Reward ${reward:.4f}")
                return current

        if time.time() - started > MONITOR_TIMEOUT:
            log(f"⏰ Timeout menunggu {label}, tandai failed.")
            sb(
                "PATCH",
                f"tasks?id=eq.{task_id}",
                {"status": "failed", "error": "timeout", "finished_at": now_iso()},
            )
            return {"status": "failed", "error": "timeout"}

        time.sleep(MONITOR_INTERVAL)


def main():
    validate_config()

    state = load_state()

    print("=" * 55)
    print(f" 🤖 PR.Social Worker — @{IG_USER}")
    print("    Termux (pengambil task) → Supabase → Extension")
    print("=" * 55)
    print(f" Supabase : {SUPABASE_URL}")
    print(f" Jeda     : {POLL_MIN}-{POLL_MAX} detik antar task")
    print("=" * 55 + "\n")

    # Kalau bot dimatikan saat flood, jangan langsung menghantam API lagi.
    resume_pending_flood(state)

    total_done = 0
    total_reward = 0.0

    while True:
        waiting = find_waiting_task()

        if waiting and reset_if_stale(waiting, state):
            time.sleep(random.uniform(RELEASE_DELAY_MIN, RELEASE_DELAY_MAX))
            continue

        if waiting:
            row = waiting
            log(f"📥 Melanjutkan task {row['action']} #{row['order_id']} ({row['status']})")
        else:
            # Order bermasalah sedang diistirahatkan: jangan panggil API
            # PR.Social sama sekali sampai jedanya habis.
            remaining = skip_remaining(state)
            if remaining > 0:
                order_id = state.get("skip_order_id") or "-"
                log(
                    f"⏭️ Order #{order_id} masih dilewati, "
                    f"tunggu {int(remaining)}s..."
                )
                time.sleep(remaining)
                continue

            fetched = fetch_order(state)
            if fetched.get("status") == "wait":
                # Sudah tidur di dalam fetch_order (flood / akun dijeda).
                continue
            if fetched.get("status") == "invalid_order":
                order_id = fetched.get("order_id") or "-"
                reason = fetched.get("reason") or "link_tidak_valid"
                if release_assignment(order_id, "cancel", state):
                    log(f"🔎 Order #{order_id} link rusak, cek order berikutnya...")
                    time.sleep(random.uniform(RELEASE_DELAY_MIN, RELEASE_DELAY_MAX))
                    continue
                apply_dead_skip(state, order_id, reason)
                continue
            if fetched.get("status") != "order":
                time.sleep(random.uniform(POLL_MIN, POLL_MAX))
                continue

            order = fetched["order"]
            action = fetched["action"]
            log(f"🎯 Order {action} #{order['id']} → {order['url']}")

            queued = enqueue_order(order, action, state)
            if queued.get("status") == "skip":
                reason = queued.get("reason") or "gagal"
                order_id = order["id"]
                if reason in ALREADY_RELEASED_ERRORS:
                    log(
                        f"ℹ️ Order #{order_id} sudah selesai/dilepas ({reason}), "
                        "cek order berikutnya..."
                    )
                    clear_order_entry(state, order_id)
                    time.sleep(random.uniform(RELEASE_DELAY_MIN, RELEASE_DELAY_MAX))
                    continue
                kind = release_kind(reason)
                if release_assignment(order_id, kind, state):
                    log(f"🔎 Order #{order_id} dilepas, cek order berikutnya...")
                    time.sleep(random.uniform(RELEASE_DELAY_MIN, RELEASE_DELAY_MAX))
                    continue
                if kind == "cancel":
                    apply_dead_skip(state, order_id, reason)
                else:
                    apply_skip(state, order_id, reason)
                continue
            if queued.get("status") != "task":
                order_id = order["id"]
                if release_assignment(order_id, "ignore", state):
                    log(f"🔎 Order #{order_id} dilepas, cek order berikutnya...")
                    time.sleep(random.uniform(RELEASE_DELAY_MIN, RELEASE_DELAY_MAX))
                else:
                    apply_skip(state, order_id, "gagal_antre")
                continue

            row = queued["row"]
            log("📤 Masuk ke antrean Supabase, menunggu extension...")

        result = monitor_task(row)
        order_id = row.get("order_id")

        if result and result.get("status") == "done":
            total_done += 1
            total_reward += float(result.get("reward") or 0)
            clear_order_entry(state, order_id)
            log(
                f"💰 Total sesi: {total_done} task selesai / "
                f"${total_reward:.2f}"
            )

        if result and result.get("status") == "failed":
            reason = result.get("error") or "gagal"
            # Link mati / task tidak bisa diselesaikan: lepas penugasannya
            # supaya akun bebas mengambil order berikutnya (tanpa laporan selesai).
            if reason in ALREADY_RELEASED_ERRORS:
                log(
                    f"ℹ️ Order #{order_id} sudah selesai/dilepas ({reason}), "
                    "cek order berikutnya..."
                )
                clear_order_entry(state, order_id)
                time.sleep(random.uniform(RELEASE_DELAY_MIN, RELEASE_DELAY_MAX))
                continue
            kind = release_kind(reason)
            if release_assignment(order_id, kind, state):
                log(f"🔎 Order #{order_id} dilepas, cek order berikutnya...")
                time.sleep(random.uniform(RELEASE_DELAY_MIN, RELEASE_DELAY_MAX))
                continue
            # Fallback kalau pelepasan gagal: jeda bertingkat supaya tidak flood.
            if kind == "cancel":
                apply_dead_skip(state, order_id, reason)
            else:
                apply_skip(state, order_id, reason)
            continue

        if result and result.get("status") == AWAIT_REPORT:
            # Laporan belum terkirim (flood / akun dijeda / jaringan).
            # Task tetap bertanda awaiting_report, coba lagi nanti.
            delay = AWAIT_REPORT_RETRY
            try:
                hint = float(result.get("retry_after") or 0)
            except (TypeError, ValueError):
                hint = 0
            if hint > delay:
                delay = min(hint, 900)
            if result.get("error") == "flood":
                # Simpan juga di state supaya restart tidak langsung melapor.
                state["flood_until"] = time.time() + delay
                save_state(state)
            log(f"😴 Laporan tertunda, coba lagi dalam {delay:.0f}s...\n")
        else:
            delay = random.uniform(POLL_MIN, POLL_MAX)
            log(f"😴 Jeda {delay:.0f} detik...\n")
        time.sleep(delay)
        if result and result.get("status") == AWAIT_REPORT and state.get("flood_until"):
            state.pop("flood_until", None)
            save_state(state)


if __name__ == "__main__":
    allowed, pid = acquire_lock()
    if not allowed:
        print(
            f"❌ Bot lain masih berjalan (PID {pid}). "
            "Hentikan dulu supaya tidak flood."
        )
        print(f"   Coba: kill {pid}")
        sys.exit(1)
    try:
        main()
    except KeyboardInterrupt:
        print("\n\nBot dihentikan oleh pengguna.")
    finally:
        release_lock()
