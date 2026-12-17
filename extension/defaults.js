// Nilai awal saat extension pertama kali dipasang.
// SENGAJA KOSONG — isi lewat popup (ikon extension > Pengaturan) di browser
// masing-masing. Jangan menaruh token/key asli di file ini kalau repo publik.
const PR_DEFAULTS = {
  token: "",
  username: "",
  // Supabase wajib: satu-satunya sumber task. Bot Termux yang mengisi
  // antrean dan mengirim laporan ke PR.Social.
  supabaseUrl: "",
  supabaseKey: "",
};
