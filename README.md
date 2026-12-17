# PR.Social Worker folder_project_anda — Termux + Supabase + Chrome Extension

Versi baru di folder `folder_project_anda/` (folder root lama tetap utuh). Isi file bot,
extension, monitor, dan schema disamakan dengan versi asli di root, tetapi
**semua kredensial (token PR.Social, username IG, Supabase URL, dan key)
sengaja dikosongkan** agar aman di repo publik. Isi punya Anda sendiri secara
lokal dan jangan di-commit.

Pipeline:

```
bot_termux.py  ──►  Supabase (public.tasks)  ──►  Chrome Extension
   │                      ▲                           │
   │  getOrder            │ pending → processing      │ auto-klik IG
   │  insert task         │ done + awaiting_report ◄──┘
   │                      │
   └── POST /report ◄─────┘  (bot mengisi reward/failed)
```

- Bot Termux mengambil order dari PR.Social, mengisi antrean Supabase,
  memantau status, lalu **mengirim laporan ke PR.Social**.
- Extension Chrome hanya mengerjakan Like/Follow di Instagram dan menandai
  database. Extension **tidak pernah** memanggil API PR.Social.
- Reward hanya diisi bot setelah laporan diterima PR.Social.

## Isi folder `folder_project_anda/`

| File | Fungsi |
| --- | --- |
| `bot_termux.py` | Bot Termux (sama dengan versi root; isi kredensial di `KONFIGURASI` atau env) |
| `supabase/schema.sql` | Skema tabel `tasks` + RLS + trigger `updated_at` |
| `monitor/index.html` | Dashboard pemantauan antrean |
| `extension/` | Chrome extension (Manifest V3, versi `2.0.0`) |
| `extension/README.md` | Detail extension folder_project_anda |

## Status task

| Status | Arti |
| --- | --- |
| `pending` | Baru masuk dari bot, belum diambil extension |
| `processing` | Sedang dikerjakan extension (tab IG terbuka) |
| `done` + `error=awaiting_report` | Aksi Instagram selesai; menunggu bot melapor |
| `done` + `reward` terisi | Laporan PR.Social diterima |
| `failed` | Gagal (tombol tidak ditemukan, login wall, laporan ditolak, timeout, dll) |
| `skipped` | Cadangan (tidak dipakai alur utama) |

## Setup

### 1. Supabase

1. Buat project di [supabase.com](https://supabase.com).
2. **SQL Editor** → tempel isi `folder_project_anda/supabase/schema.sql` → **Run**.
   (Aman dijalankan di project yang sama dengan v1; skema tabelnya sama.)
3. Catat **Project URL** dan **anon public key** dari Project Settings → API.

### 2. Bot Termux

Konfigurasi ada di bagian `KONFIGURASI` `folder_project_anda/bot_termux.py` dan bisa dioverride
lewat environment variable. Nilai default di repo sengaja kosong — isi lokal:

```python
TOKEN = os.environ.get("PR_TOKEN", "")          # token API PR.Social Anda
IG_USER = os.environ.get("PR_IG_USER", "")      # username Instagram Anda
SUPABASE_URL = os.environ.get("SUPABASE_URL", "")   # https://xxxx.supabase.co
SUPABASE_KEY = os.environ.get("SUPABASE_KEY", "")   # anon/public key Supabase
```

Atau lewat env:

```bash
export PR_TOKEN="prsa_..."
export PR_IG_USER="username_ig_anda"
export SUPABASE_URL="https://xxxx.supabase.co"
export SUPABASE_KEY="anon-public-key"
python bot_termux.py
```

Cukup edit/export lalu:

```bash
pkg update && pkg install python -y
pip install requests

python bot_termux.py
```

Jeda dan batas bisa diubah langsung lewat konstanta di file yang sama:
`POLL_MIN`, `POLL_MAX` (jeda antar task, default 60–90 detik),
`DEAD_RECHECK`, `DEAD_RECHECK_MAX` (recheck order link mati, default 300–900
detik = 5–15 menit), `FLOOD_MAX_WAIT` (maksimal tunggu flood, default 1800
detik), serta konstanta lain di bawahnya.

Perilaku bot:

- Cek status akun via `/accounts/confirm` (cache 15 menit). Akun `confirmed`
  mengambil order FOLLOW; selain itu LIKE. Jika FOLLOW kosong, fallback LIKE.
- Insert order ke `tasks` sebagai `pending`, lalu pantau sampai extension
  selesai. Saat `done` + `error=awaiting_report`, bot `POST /report` dengan
  `order_id` sebagai **angka**, lalu mengisi `reward` dan `finished_at`.
- Laporan gangguan sementara (jaringan/5xx/flood/`account_paused`): baris tetap
  `awaiting_report`, dicoba lagi setelah ±300 detik (mengikuti `retry_after`,
  maksimal 900 detik).
- Link mati / tidak valid dilepas via `/cancel`; task gagal lain via `/ignore`.
  Bot **tidak pernah** melaporkan keduanya sebagai selesai. Setelah pelepasan
  sukses, jeda 5–15 detik lalu ambil order berikutnya.
- Jika pelepasan gagal: jeda bertingkat (link mati 5 → 10 → 15 menit; task
  gagal lain 5 → 10 → 15 → 30 menit).
- Flood (HTTP 429): menghormati `retry_after` (30 detik–30 menit), disimpan di
  `.prsocial_state.json` agar restart tidak langsung menghantam API.
- `account_paused`: menunggu bertahap, maksimal 15 menit per cek.
- Task `processing` macet > 10 menit ditandai `failed` (`stale_timeout`) dan
  dilepas. Task tanpa hasil > 10 menit ditandai `timeout`.
- Order tes ber-ID awalan `9999` (≥ 9 digit) tidak dilaporkan dan ditandai
  `tes_bukan_order_pr`.
- File `.prsocial.lock` mencegah dua instance bot berjalan bersamaan. Jangan
  hapus `.prsocial_state.json` saat bot sedang jeda.

### 3. Chrome Extension
*bisa pakai hp asal browser suport extension seperti kiwi browser,titanium broser dll

1. Buka `chrome://extensions` → aktifkan **Developer mode** → **Load unpacked**
   → pilih folder `folder_project_anda/extension/`.
2. `defaults.js` sengaja kosong di repo publik. Setelah Load unpacked, popup
   akan membuka **⚙ Pengaturan** — isi **Username Instagram**, **Project URL**,
   dan **Anon/public key** → **Tes koneksi Supabase** → **Simpan**. Nilai
   tersimpan di `chrome.storage.local` browser Anda.
3. Extension membuka tab kerja `instagram.com` (opsional lewat **Jaga tab kerja
   IG tetap terbuka**) untuk polling cepat ~5 detik lewat heartbeat. Tanpa tab
   kerja, alarm background mengecek antrean tiap 30 detik.
4. Setiap kali file extension diubah, tekan **Reload** di `chrome://extensions`.

Alur extension:

1. Klaim baris `pending` → `processing` (`worker`, `claimed_at`).
2. Buka link task, tunggu 5–7 detik, auto-klik Follow/Ikuti atau Like/Suka
   (hanya ikon besar ≥ 16px agar tidak menyentuh Like komentar), lalu verifikasi.
3. Berhasil → `status=done`, `error=awaiting_report`; bot yang melapor ke
   PR.Social dan mengisi reward.
4. Gagal → `status=failed` + alasan. `halaman_tidak_tersedia` langsung ditandai
   gagal; kegagalan lain menampilkan tombol **🔄 Coba auto-klik lagi** di panel.
5. Jika update Supabase gagal, task berfase `syncing` dan dicoba tiap heartbeat
   (5 detik). Task tertahan > 5,5 menit dimuat ulang dan dicoba sekali lagi,
   lalu `timeout_lokal`. Tab kerja ditutup → `tab_ditutup`.
6. Cooldown: 3–6 detik setelah aksi selesai, 10–15 detik setelah gagal.

## Memantau

- **Dashboard** (`folder_project_anda/monitor/index.html`): isi Supabase URL + anon key, lihat
  kartu ringkasan (Pending / Diproses / Done hari ini / Gagal hari ini / Reward
  hari ini) dan 40 task terakhir. Auto-refresh 5 detik.
- **Popup extension**: status, antrean Supabase (pending/proses/done/gagal),
  task aktif (buka / tandai selesai / lewati), statistik hari ini, log.
- **Termux**: log status task + total reward sesi.
- **Panel di halaman IG**: pojok kanan bawah, tombol **Buka halaman target ↗**,
  **⚡ Auto-klik sekarang** / **🔄 Coba auto-klik lagi**,
  **✅ Sudah, tandai selesai**, **❌ Tandai gagal**.
- **SQL**:

```sql
select order_id, action, status, reward, error, created_at, finished_at
from public.tasks
order by created_at desc
limit 20;
```

## Pengaturan extension

| Opsi | Fungsi |
| --- | --- |
| Username Instagram | Ditampilkan di popup |
| Project URL + Anon/public key | Wajib; sumber task satu-satunya |
| Jalan otomatis di background | Alarm 30 detik & heartbeat; jika mati polling berhenti |
| Auto-klik Like/Follow | Jika mati, kerjakan manual lalu **✅ Sudah, tandai selesai** |
| Jaga tab kerja IG tetap terbuka | Tab `instagram.com` dipertahankan untuk polling cepat |
| Notifikasi desktop | Notifikasi task baru |

## Troubleshooting

| Gejala | Solusi |
| --- | --- |
| `Supabase URL/key belum diisi` | Isi URL + anon key → **Tes koneksi Supabase** → **Simpan** |
| `Supabase: Invalid API key` | Pakai anon/public key (`sb_publishable_...`), bukan service role |
| `ConnectTimeout` di Termux | Cek jaringan; matikan VPN/Private DNS; ganti Wi-Fi ↔ data seluler |
| Task stuck `processing` | Tab ditutup → `tab_ditutup`; macet > 5,5 menit → `timeout_lokal`; bot menandai `stale_timeout` setelah 10 menit |
| Auto-klik tidak jalan | Reload extension; pastikan login IG; cek log `IG: ...`; tekan **⚡ Auto-klik sekarang** |
| `tombol_like_tidak_ditemukan` / `tombol_follow_tidak_ditemukan` | Kerjakan manual lalu **✅ Sudah, tandai selesai** |
| `halaman_tidak_tersedia` | Bot melepas via `/cancel`, jeda cadangan 5 → 10 → 15 menit jika gagal |
| `login_atau_verifikasi_instagram` | Login ulang IG, lalu **🔄 Coba auto-klik lagi** |
| Reward tidak masuk | Cek `error` di `tasks`; `awaiting_report` = laporan belum terkirim dan akan dicoba bot |
| `flood` | Bot menunggu `retry_after` (30 detik–30 menit), state disimpan di `.prsocial_state.json` |
| `tes_bukan_order_pr` | Order tes prefix `9999`; tidak dilaporkan ke PR.Social |

## Catatan risiko

- Link mati tidak pernah dilaporkan selesai; dilepas via `/cancel` / `/ignore`
  sesuai aturan PR.Social.
- Auto-klik Like/Follow melanggar ToS Instagram dan berisiko akun dibatasi.
- Folder `folder_project_anda/` bersih dari kredensial: token PR.Social, username IG, Supabase
  URL, dan key tidak disertakan. Isi secara lokal di `folder_project_anda/bot_termux.py` / env
  (jangan di-commit) dan lewat popup extension (`chrome.storage.local`).
  Jangan commit `.prsocial_state.json`, `.prsocial.lock`, `.env`, atau
  `__pycache__/`. RLS `schema.sql` hanya membuka `tasks` untuk
  select/insert/update (tanpa delete).
