# Skrip Instalasi PCB Creator Studio (KiCad 9/10 + atopile)

Direktori ini berisi skrip pengecekan dependensi dan instalasi interaktif untuk **Windows** dan **Linux** dengan **logging step-by-step lengkap** di folder `logs/install_YYYYMMDD_HHMMSS.log`.

## Windows (PowerShell / Double-click)

- **Cek + instal interaktif (tanya dulu sebelum instal):**
  - Klik dua kali `scripts\install.bat`, atau jalankan di PowerShell:
    ```powershell
    powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1
    ```
- **Mode audit saja (tidak mengubah sistem):**
  ```powershell
  .\scripts\install.ps1 -CheckOnly
  ```
- **Opsi tambahan:** `-SkipKiCad`, `-SkipAtopile`, `-Yes` (auto-konfirmasi), `-LogDir <path>`.

Skrip otomatis mendeteksi **KiCad 9/10** di `C:\Program Files\KiCad\<versi>\bin\kicad-cli.exe` (maupun `%LOCALAPPDATA%\Programs\KiCad` dan `PATH`), **library resmi symbols/footprints**, **devDependencies npm** (`tsx`, `typescript`), serta **atopile (`ato`/`atopile`)** via `uv` / `pipx` / `pip`, lalu menulis `KICAD_CLI_PATH` dan `ATO_CLI_PATH` ke `.env` (UTF-8 tanpa BOM) tanpa menimpa variabel lain.

## Linux (Bash)

- **Cek + instal interaktif (tanya dulu sebelum instal):**
  ```bash
  bash scripts/install.sh
  ```
- **Mode audit saja (tidak mengubah sistem):**
  ```bash
  bash scripts/install.sh --check-only
  ```
- **Opsi tambahan:** `--skip-kicad`, `--skip-atopile`, `--yes`, `--log-dir <path>`.

Pada Ubuntu/Linux Mint, skrip menawarkan PPA resmi `ppa:kicad/kicad-10.0-releases` bila KiCad belum terpasang; pada **Debian 13** (yang sudah menyediakan KiCad 9) skrip menerima KiCad >= 9 langsung tanpa peringatan palsu. Untuk **atopile (`^0.16.0`)**, skrip memprioritaskan `uv tool install atopile` lalu `pipx` atau `.venv`, dan memeriksa status `GEMINI_API_KEY` di `.env` tanpa mencetak nilainya ke log.

## Troubleshooting dari Log

Setiap perintah yang dijalankan tercatat dengan format:
- `[STEP X/7]` penanda tahapan
- `[CMD]` perintah lengkap yang dieksekusi
- `exit=<kode>` & `elapsed=<detik>` beserta output lengkap (`stdout` + `stderr`)
- `[ERROR]` / `[WARN]` dengan lokasi file log dan saran perbaikan.

Jika instalasi gagal, buka file log terbaru di `logs/install_*.log` dan cari `[ERROR]` atau `exit=`.
