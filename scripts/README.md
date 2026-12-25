# Skrip Instalasi PCB Creator Studio (KiCad 10)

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

Skrip otomatis mendeteksi instalasi **KiCad 10** di `C:\Program Files\KiCad\10.0\bin\kicad-cli.exe` (maupun `%LOCALAPPDATA%\Programs\KiCad` dan `PATH`), lalu menyimpan `KICAD_CLI_PATH` ke file `.env` tanpa menimpa variabel lain.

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

Pada Ubuntu/Linux Mint, skrip menggunakan PPA resmi `ppa:kicad/kicad-10.0-releases` setelah mendapatkan persetujuan Anda.

## Troubleshooting dari Log

Setiap perintah yang dijalankan tercatat dengan format:
- `[STEP X/7]` penanda tahapan
- `[CMD]` perintah lengkap yang dieksekusi
- `exit=<kode>` & `elapsed=<detik>` beserta output lengkap (`stdout` + `stderr`)
- `[ERROR]` / `[WARN]` dengan lokasi file log dan saran perbaikan.

Jika instalasi gagal, buka file log terbaru di `logs/install_*.log` dan cari `[ERROR]` atau `exit=`.
