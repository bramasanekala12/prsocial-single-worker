# PR.Social Worker — Chrome Extension

Extension eksekutor untuk pipeline `Termux → Supabase → Chrome`:

- **Supabase (antrean)** — bot Termux mengisi tabel `tasks`; extension mengklaim,
  membuka link IG, auto-klik Like/Follow, lalu menandai aksi selesai. **Laporan
  ke PR.Social dikirim bot Termux**, bukan oleh extension.

Extension tidak pernah memanggil API PR.Social: tidak ada `getOrder` dan tidak
ada `POST /report` dari browser.

## Install

1. `chrome://extensions` → aktifkan **Developer mode**.
2. **Load unpacked** → pilih folder `v2/extension/`.
3. **Isi kredensial lewat popup**: klik ikon → **⚙ Pengaturan** → isi
   **Supabase URL + anon key** (dan username/token bila perlu) →
   **Tes koneksi Supabase** → “✅ Terhubung” → **Simpan**. `defaults.js`
   sengaja kosong di repo publik.
4. Nilai yang diisi lewat popup disimpan di `chrome.storage.local`.

Jalankan `v2/supabase/schema.sql` dulu di project Supabase (lihat README utama
di `v2/README.md`).

> Setiap kali file extension diubah, klik **Reload** di `chrome://extensions`.
> Tanpa reload, Chrome masih memakai kode lama (popup tanpa field Supabase,
> auto-klik lama, dsb).

## Alur mode Supabase

1. Bot Termux insert task `pending`.
2. Extension (tab kerja IG atau alarm 30 detik) klaim task → `processing`.
3. Tab kerja dibuka ke URL task, tunggu 5–7 detik.
4. Auto-klik:
   - `FOLLOW` → tombol **Follow/Ikuti** di header profil,
   - `LIKE` → ikon **Like/Suka** pada postingan (verifikasi jadi **Unlike**).
5. Extension menandai Supabase → `done` + `error=awaiting_report`
   (**tanpa** menghubungi PR.Social).
6. Bot Termux melihat penanda itu, mengirim `POST /report` ke PR.Social
   (`order_id` sebagai **angka**), lalu update Supabase → `done` + `reward`
   atau `failed` + alasan.
7. Cooldown extension 3–6 detik; bot ambil order berikutnya setelah 60–90 detik
   saat task selesai, atau 5–15 detik setelah order gagal dilepas.

Kalau auto-klik gagal (tombol tidak ditemukan / belum login), task **tidak
langsung dibuang**: panel menampilkan alasan + tombol **🔄 Coba auto-klik lagi**.
Kamu bisa kerjakan manual lalu tekan **✅ Sudah, tandai selesai**, atau tekan
**❌ Lapor gagal**. Pengecualian: kalau halaman target memang sudah tidak ada
(`halaman_tidak_tersedia`), task langsung ditandai gagal supaya tidak
menggantung. Task juga dilepas otomatis kalau bot sudah menandainya `failed`
(timeout ±10 menit) atau task menggantung > 5,5 menit.

Kalau update Supabase gagal, task disimpan dengan fase `syncing` dan dicoba lagi
setiap heartbeat (5 detik). Ini hanya sinkronisasi status, bukan laporan.

`order_id` dikirim ke PR.Social oleh bot sebagai **angka**, bukan string.
PR.Social menolak string dengan error `order_not_taken` walau order-nya valid.

Kalau laporan bot gagal sementara (jaringan/5xx/`flood`/`account_paused`),
baris **tidak** ditandai `failed`: tetap `done` + `awaiting_report` dan bot
mencoba lagi setiap ±5–15 menit (mengikuti `retry_after` dari PR.Social).
Error bisnis (mis. `order_not_taken`) baru ditandai `failed`.

Kalau browser/HP sempat tidur sehingga task tertahan lebih dari 5,5 menit,
extension memuat ulang halaman kerja dan mencoba **sekali lagi** sebelum
menandai `timeout_lokal`. Tetap disarankan layar/Chrome tidak dibekukan saat
bot berjalan, karena order di PR.Social punya masa berlaku.

## Panel di halaman Instagram

Pojok kanan bawah menampilkan task aktif, tombol buka link, dan tombol
**✅ Sudah, tandai selesai** (tidak mengirim laporan). Di mode antrean ada
tombol **⚡ Auto-klik sekarang** untuk memicu/mengulang auto-klik kapan saja
selama halaman target terbuka.

## Troubleshooting auto-klik

1. Pastikan chip popup **SUPABASE** dan antrean punya task `pending`.
2. Pastikan browser ini sudah login Instagram (buka `instagram.com`).
3. Buka popup → bagian **Log**: baris `IG: Auto-klik ... dimulai` dan
   `IG: Gagal ...` menunjukkan apa yang dideteksi (jumlah ikon, article,
   daftar label tombol yang terlihat, dll).
4. Di panel IG, tekan **⚡ Auto-klik sekarang**.
5. Kalau tetap gagal, lakukan Like/Follow manual, lalu
   **✅ Sudah, tandai selesai**. Bot Termux yang akan melapor ke PR.Social.

Kalau halaman menampilkan “Sorry, this page isn't available” / “Halaman ini
tidak tersedia” (akun/postingan dihapus atau link rusak), extension mendeteksi
itu sebagai `halaman_tidak_tersedia` dan langsung menandai task gagal. Bot
Termux **tidak pernah** melaporkannya sebagai selesai; bot melepas penugasan
lewat `/cancel` ke PR.Social (order disembunyikan ±24 jam untuk akun ini),
jeda 5–15 detik, lalu mengambil order berikutnya. Kalau pelepasan gagal, bot
memakai jeda cadangan 5 → 10 → 15 menit. Task gagal lain dilepas lewat
`/ignore` dengan aturan yang sama.

## Pengaturan

| Opsi | Fungsi |
| --- | --- |
| Auto-klik Like/Follow | Matikan untuk mengeksekusi manual |
| Jaga tab kerja IG | Polling cepat (~5 detik) selama tab `instagram.com` terbuka |
| Jalan otomatis | Alarm 30 detik saat tidak ada tab kerja |
| Buka link task otomatis | Selalu membuka tab kerja untuk task dari antrean |
| Tutup tab IG setelah lapor | Menutup tab kerja setelah aksi selesai |
| Notifikasi desktop | Task baru & task selesai |

## Struktur file

```
extension/
├─ manifest.json     # Manifest V3 + host permission Supabase
├─ defaults.js       # placeholder kosong (isi lokal lewat popup)
├─ background.js     # antrean, klaim, sinkronisasi status (tanpa lapor)
├─ popup.html/.css/.js  # monitor antrean, task, statistik, log
├─ instagram.js      # panel + auto-klik Like/Follow
└─ icons/
```

Dashboard pemantauan terpisah ada di `../monitor/index.html` (buka di browser,
isi Supabase URL + anon key).

## Catatan

- Auto-klik memakai selector DOM Instagram (`svg[aria-label="Like"]`,
  `button` teks `Follow`). Kalau Instagram mengubah markup, selector ada di
  bagian atas `instagram.js`.
- Risiko pembatasan akun ada di sisi Instagram; extension tidak menjamin
  aksi diterima PR.Social jika akun target sudah di-like/follow.
- Tidak ada token/key asli di folder ini. Kredensial diisi lewat popup dan
  disimpan di `chrome.storage.local`; jangan commit nilai asli ke repo publik.