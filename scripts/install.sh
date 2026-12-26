#!/usr/bin/env bash
# ==============================================================================
# PCB Creator Studio — Linux Dependency Checker & Interactive Installer
# Target: KiCad 10 + Node.js 22+ (node:sqlite) + Python 3 + npm packages
#         (+ optional atopile CLI)
#
# Fitur:
#   - Pengecekan dependensi detail sebelum melakukan perubahan apa pun
#   - Konfirmasi interaktif (menampilkan daftar paket/library & perintah persis)
#   - Logging lengkap step-by-step ke terminal DAN logs/install_YYYYMMDD_HHMMSS.log
#   - Mudah di-trace: mencatat perintah, exit code, stdout/stderr, dan saran perbaikan
#
# Pemakaian:
#   bash scripts/install.sh                # Cek + instal interaktif (tanya dulu)
#   bash scripts/install.sh --check-only   # Audit saja, tanpa mengubah sistem
#   bash scripts/install.sh --skip-kicad   # Lewati instalasi KiCad 10
#   bash scripts/install.sh --skip-atopile # Lewati instalasi atopile opsional
#   bash scripts/install.sh --yes          # Auto-konfirmasi semua prompt
# ==============================================================================

set -u
set -o pipefail

# ------------------------- Argumen & Konfigurasi ------------------------------
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
LOG_DIR="${REPO_ROOT}/logs"
CHECK_ONLY=0
AUTO_YES=0
SKIP_KICAD=0
SKIP_ATOPILE=0
MIN_KICAD_MAJOR=9
TARGET_KICAD_MAJOR=10
MIN_NODE_MAJOR=22
TOTAL_STEPS=7

while [[ $# -gt 0 ]]; do
  case "$1" in
    --check-only)   CHECK_ONLY=1 ;;
    --yes|-y)       AUTO_YES=1 ;;
    --skip-kicad)   SKIP_KICAD=1 ;;
    --skip-atopile) SKIP_ATOPILE=1 ;;
    --log-dir)
      shift
      if [[ $# -eq 0 ]]; then
        echo "ERROR: --log-dir membutuhkan path direktori." >&2
        exit 2
      fi
      LOG_DIR="$1"
      ;;
    --help|-h)
      sed -n '2,18p' "${BASH_SOURCE[0]}"
      exit 0
      ;;
    *)
      echo "ERROR: Argumen tidak dikenal: $1 (gunakan --help)" >&2
      exit 2
      ;;
  esac
  shift
done

mkdir -p "${LOG_DIR}"
TIMESTAMP="$(date +%Y%m%d_%H%M%S)"
LOG_FILE="${LOG_DIR}/install_${TIMESTAMP}.log"
touch "${LOG_FILE}"

# Warna ANSI hanya jika terminal interaktif
if [[ -t 1 ]]; then
  C_RESET='\033[0m'
  C_INFO='\033[0;36m'
  C_OK='\033[0;32m'
  C_WARN='\033[0;33m'
  C_ERR='\033[0;31m'
  C_STEP='\033[1;34m'
  C_CMD='\033[0;90m'
else
  C_RESET=''; C_INFO=''; C_OK=''; C_WARN=''; C_ERR=''; C_STEP=''; C_CMD=''
fi

# Pelacakan hasil per komponen
ERRORS=()
WARNINGS=()
INSTALLED=()
SKIPPED=()
CURRENT_STEP=0

# ------------------------- Fungsi Logging & Utilitas --------------------------
log_write() {
  local level="$1"
  local color="$2"
  local msg="$3"
  local ts
  ts="$(date '+%Y-%m-%d %H:%M:%S')"
  printf "[%s] [%-5s] %s\n" "${ts}" "${level}" "${msg}" >> "${LOG_FILE}"
  printf "${color}[%s] [%-5s] %s${C_RESET}\n" "${ts}" "${level}" "${msg}"
}

log_info()  { log_write "INFO"  "${C_INFO}" "$1"; }
log_ok()    { log_write "OK"    "${C_OK}"   "$1"; }
log_warn()  { log_write "WARN"  "${C_WARN}" "$1"; WARNINGS+=("$1"); }
log_err()   { log_write "ERROR" "${C_ERR}"  "$1"; ERRORS+=("$1"); }

log_step() {
  CURRENT_STEP=$((CURRENT_STEP + 1))
  local title="$1"
  local banner="[STEP ${CURRENT_STEP}/${TOTAL_STEPS}] ${title}"
  printf "\n[%s] ============================================================\n" "$(date '+%Y-%m-%d %H:%M:%S')" >> "${LOG_FILE}"
  printf "[%s] %s\n" "$(date '+%Y-%m-%d %H:%M:%S')" "${banner}" >> "${LOG_FILE}"
  printf "\n${C_STEP}%s${C_RESET}\n" "${banner}"
}

# Trap error tak terduga agar baris dan perintah yang gagal tercatat jelas
on_interrupt() {
  log_warn "Instalasi dihentikan oleh pengguna (SIGINT/SIGTERM). Log parsial tersimpan di: ${LOG_FILE}"
  exit 130
}
trap on_interrupt INT TERM

# Jalankan perintah dengan logging lengkap stdout, stderr, durasi, dan exit code
run_traced() {
  local desc="$1"
  shift
  local cmd_str
  cmd_str="$(printf '%q ' "$@")"
  local t_start t_end elapsed tmp_out rc
  t_start="$(date +%s)"
  tmp_out="$(mktemp)"

  log_write "CMD" "${C_CMD}" "${desc} -> ${cmd_str}"
  "$@" > >(tee -a "${tmp_out}") 2> >(tee -a "${tmp_out}" >&2)
  rc=$?
  t_end="$(date +%s)"
  elapsed=$((t_end - t_start))

  {
    echo "--- OUTPUT START (${desc}, exit=${rc}, elapsed=${elapsed}s) ---"
    cat "${tmp_out}"
    echo "--- OUTPUT END (${desc}) ---"
  } >> "${LOG_FILE}"
  rm -f "${tmp_out}"

  if [[ ${rc} -ne 0 ]]; then
    log_err "GAGAL: ${desc} (exit code=${rc}, durasi=${elapsed}s). Periksa detail output di ${LOG_FILE}"
  else
    log_ok "SELESAI: ${desc} (exit code=0, durasi=${elapsed}s)"
  fi
  return ${rc}
}

# Konfirmasi eksplisit kepada user sebelum instalasi apa pun
ask_confirm() {
  local title="$1"
  local reason="$2"
  local packages="$3"
  local est_size="$4"
  local cmd_preview="$5"

  printf '\n%s\n' "------------------------------------------------------------" | tee -a "${LOG_FILE}"
  printf "KONFIRMASI INSTALASI: %s\n" "${title}" | tee -a "${LOG_FILE}"
  printf "  Alasan        : %s\n" "${reason}" | tee -a "${LOG_FILE}"
  printf "  Paket/Library : %s\n" "${packages}" | tee -a "${LOG_FILE}"
  printf "  Estimasi      : %s\n" "${est_size}" | tee -a "${LOG_FILE}"
  printf "  Perintah      : %s\n" "${cmd_preview}" | tee -a "${LOG_FILE}"
  printf '%s\n' "------------------------------------------------------------" | tee -a "${LOG_FILE}"

  if [[ ${CHECK_ONLY} -eq 1 ]]; then
    log_info "[check-only] Melewati instalasi '${title}'."
    SKIPPED+=("${title} (check-only)")
    return 1
  fi

  if [[ ${AUTO_YES} -eq 1 ]]; then
    log_info "[--yes] Mengonfirmasi otomatis instalasi '${title}'."
    return 0
  fi

  if [[ ! -t 0 ]]; then
    log_warn "Stdin non-interaktif; melewati instalasi '${title}'. Jalankan dengan --yes untuk konfirmasi otomatis."
    SKIPPED+=("${title} (non-interactive)")
    return 1
  fi

  local ans=""
  while true; do
    read -r -p "Lanjutkan instalasi '${title}'? [y/N]: " ans
    printf "[PROMPT] %s -> jawaban user: '%s'\n" "${title}" "${ans}" >> "${LOG_FILE}"
    case "${ans}" in
      y|Y|yes|YES|ya|YA)
        return 0
        ;;
      ""|n|N|no|NO|tidak|TIDAK)
        log_info "User memilih MELEWATI instalasi '${title}'."
        SKIPPED+=("${title} (dilewati user)")
        return 1
        ;;
      *)
        echo "Masukkan 'y' untuk lanjut atau 'n' untuk melewati."
        ;;
    esac
  done
}

# Helper privilege sudo
SUDO_BIN=""
HAS_SUDO=0
detect_privilege() {
  if [[ "$(id -u)" -eq 0 ]]; then
    SUDO_BIN=""
    HAS_SUDO=1
    log_info "User saat ini adalah root (uid=0)."
  elif command -v sudo >/dev/null 2>&1; then
    if sudo -n true >/dev/null 2>&1; then
      SUDO_BIN="sudo"
      HAS_SUDO=1
      log_info "Akses sudo aktif (tanpa password)."
    else
      SUDO_BIN="sudo"
      HAS_SUDO=1
      log_info "Perintah sudo tersedia (akan meminta password jika instalasi disetujui)."
    fi
  else
    SUDO_BIN=""
    HAS_SUDO=0
    log_warn "User non-root dan 'sudo' tidak tersedia — instalasi paket sistem OS tidak dapat dijalankan otomatis."
  fi
}

run_priv() {
  local desc="$1"
  shift
  if [[ -n "${SUDO_BIN}" ]]; then
    run_traced "${desc}" "${SUDO_BIN}" "$@"
  else
    run_traced "${desc}" "$@"
  fi
}

# Helper update/tulis KICAD_CLI_PATH ke .env tanpa menghapus variable lain
update_env_var() {
  local env_file="${REPO_ROOT}/.env"
  local key="$1"
  local val="$2"
  local tmp_env
  if [[ ! -f "${env_file}" ]]; then
    if [[ -f "${REPO_ROOT}/.env.example" ]]; then
      cp "${REPO_ROOT}/.env.example" "${env_file}"
      log_info "Membuat .env dari .env.example"
    else
      touch "${env_file}"
      log_info "Membuat file .env baru"
    fi
  fi
  tmp_env="$(mktemp)"
  grep -v "^${key}=" "${env_file}" > "${tmp_env}" || true
  printf '%s="%s"\n' "${key}" "${val}" >> "${tmp_env}"
  mv "${tmp_env}" "${env_file}"
  log_ok "Menyimpan ${key}=\"${val}\" ke ${env_file}"
}

# ==============================================================================
# MULAI AUDIT & INSTALASI
# ==============================================================================
log_info "PCB Creator Studio — Installer Linux (Target: KiCad ${TARGET_KICAD_MAJOR})"
log_info "Root proyek : ${REPO_ROOT}"
log_info "File log    : ${LOG_FILE}"
log_info "Mode        : check_only=${CHECK_ONLY}, auto_yes=${AUTO_YES}, skip_kicad=${SKIP_KICAD}, skip_atopile=${SKIP_ATOPILE}"

# ----------------------------- STEP 1: Lingkungan -----------------------------
log_step "Audit Sistem Operasi, Hak Akses, Disk, dan Jaringan"

OS_ID="unknown"
OS_VERSION="unknown"
OS_NAME="$(uname -srm)"
OS_CODENAME=""
if [[ -f /etc/os-release ]]; then
  # shellcheck disable=SC1091
  source /etc/os-release
  OS_ID="${ID:-unknown}"
  OS_VERSION="${VERSION_ID:-unknown}"
  OS_CODENAME="${VERSION_CODENAME:-}"
  OS_NAME="${PRETTY_NAME:-${OS_NAME}}"
fi
ARCH="$(uname -m)"
log_info "OS          : ${OS_NAME} (id=${OS_ID}, ver=${OS_VERSION}, codename=${OS_CODENAME:-n/a}, arch=${ARCH})"
log_info "User        : $(id -un) (uid=$(id -u), gid=$(id -g))"

detect_privilege

FREE_KB="$(df -Pk "${REPO_ROOT}" | awk 'NR==2 {print $4}')"
FREE_GB="$(awk -v kb="${FREE_KB:-0}" 'BEGIN { printf "%.1f", kb / 1048576 }')"
log_info "Ruang disk  : ${FREE_GB} GB tersedia di ${REPO_ROOT}"
if [[ "${FREE_KB:-0}" -lt 3145728 ]]; then
  log_warn "Ruang disk kosong kurang dari 3.0 GB (${FREE_GB} GB). KiCad 10 + library resmi biasanya membutuhkan ~1.5–2.5 GB."
fi

# Deteksi package manager
PKG_MGR="none"
if command -v apt-get >/dev/null 2>&1; then PKG_MGR="apt"
elif command -v dnf >/dev/null 2>&1; then PKG_MGR="dnf"
elif command -v pacman >/dev/null 2>&1; then PKG_MGR="pacman"
fi
log_info "Pkg manager : ${PKG_MGR}"

# Cek konektivitas sederhana (timeout pendek, tidak fatal di check-only)
NET_OK=0
if command -v curl >/dev/null 2>&1; then
  if curl -sSfI --max-time 4 https://registry.npmjs.org/ >/dev/null 2>&1; then
    NET_OK=1
    log_ok "Koneksi jaringan ke registry.npmjs.org OK."
  else
    log_warn "Tidak dapat menjangkau https://registry.npmjs.org/ (cek proxy/firewall jika ingin menginstal paket online)."
  fi
else
  log_warn "Utilitas 'curl' belum terpasang; pengecekan jaringan otomatis dilewati."
fi

# ----------------------------- STEP 2: Node.js & npm --------------------------
log_step "Pengecekan Node.js (>= ${MIN_NODE_MAJOR} untuk node:sqlite) & npm"

NODE_OK=0
if command -v node >/dev/null 2>&1; then
  NODE_VER="$(node -v)"
  NODE_MAJOR="$(printf '%s' "${NODE_VER}" | sed -E 's/^v([0-9]+).*/\1/')"
  log_info "Node.js terdeteksi: ${NODE_VER} ($(command -v node))"
  if [[ "${NODE_MAJOR}" -ge "${MIN_NODE_MAJOR}" ]]; then
    if node -e "import('node:sqlite').then(() => process.exit(0)).catch(() => process.exit(1))" >/dev/null 2>&1; then
      log_ok "Modul built-in 'node:sqlite' tersedia dan siap dipakai."
      NODE_OK=1
    else
      log_warn "Node ${NODE_VER} tidak menyediakan 'node:sqlite'. Disarankan Node.js 22 LTS terbaru atau lebih tinggi."
    fi
  else
    log_warn "Node.js ${NODE_VER} terlalu lama (butuh >= v${MIN_NODE_MAJOR}.x untuk node:sqlite)."
  fi
else
  log_warn "Node.js tidak ditemukan di PATH."
fi

if [[ ${NODE_OK} -eq 0 ]]; then
  if [[ "${PKG_MGR}" == "apt" && ${HAS_SUDO} -eq 1 ]]; then
    if ask_confirm \
      "Node.js 22 LTS & npm" \
      "Backend Express menggunakan modul built-in 'node:sqlite' (tersedia di Node >= 22) serta Vite frontend." \
      "nodejs (v22.x dari NodeSource), npm, curl, ca-certificates, gnupg" \
      "~90 MB" \
      "apt-get update && apt-get install -y curl ca-certificates gnupg && NodeSource setup_22.x && apt-get install -y nodejs"; then
      run_priv "Update apt index" apt-get update
      run_priv "Instal prasyarat NodeSource (curl, ca-certificates, gnupg)" apt-get install -y curl ca-certificates gnupg
      if run_traced "Tambahkan repositori NodeSource 22.x" bash -c "curl -fsSL https://deb.nodesource.com/setup_22.x | ${SUDO_BIN:+$SUDO_BIN }bash -"; then
        if run_priv "Instal Node.js 22 LTS" apt-get install -y nodejs; then
          INSTALLED+=("Node.js 22 LTS ($(node -v))")
        fi
      fi
    fi
  elif [[ "${PKG_MGR}" == "dnf" && ${HAS_SUDO} -eq 1 ]]; then
    if ask_confirm "Node.js 22 & npm" "Dibutuhkan backend Express + node:sqlite." "nodejs22, npm" "~90 MB" "dnf install -y nodejs22 npm"; then
      if run_priv "Instal Node.js 22 via dnf" dnf install -y nodejs22 npm; then
        INSTALLED+=("Node.js 22 (dnf)")
      fi
    fi
  elif [[ "${PKG_MGR}" == "pacman" && ${HAS_SUDO} -eq 1 ]]; then
    if ask_confirm "Node.js & npm" "Dibutuhkan backend Express + node:sqlite." "nodejs, npm" "~90 MB" "pacman -S --needed nodejs npm"; then
      if run_priv "Instal Node.js via pacman" pacman -S --needed --noconfirm nodejs npm; then
        INSTALLED+=("Node.js (pacman)")
      fi
    fi
  else
    log_warn "Instalasi Node.js otomatis tidak tersedia (pkg_mgr=${PKG_MGR}, has_sudo=${HAS_SUDO}). Pasang Node.js >= 22 secara manual dari https://nodejs.org atau nvm."
  fi
fi

# ----------------------------- STEP 3: Python 3 -------------------------------
log_step "Pengecekan Python 3 & venv (untuk build_pipeline.py / atopile)"

PY_BIN=""
if command -v python3 >/dev/null 2>&1; then
  PY_BIN="$(command -v python3)"
  log_ok "Python 3 terdeteksi: $(python3 --version 2>&1) (${PY_BIN})"
else
  log_warn "python3 tidak ditemukan di PATH."
  if [[ "${PKG_MGR}" == "apt" && ${HAS_SUDO} -eq 1 ]]; then
    if ask_confirm "Python 3 & venv/pip" "Dibutuhkan oleh scripts build_pipeline.py dan CLI opsional atopile." "python3, python3-pip, python3-venv" "~60 MB" "apt-get install -y python3 python3-pip python3-venv"; then
      if run_priv "Instal Python 3" apt-get install -y python3 python3-pip python3-venv; then
        PY_BIN="$(command -v python3 || true)"
        INSTALLED+=("Python 3")
      fi
    fi
  elif [[ "${PKG_MGR}" == "dnf" && ${HAS_SUDO} -eq 1 ]]; then
    if ask_confirm "Python 3 & pip" "Dibutuhkan oleh build_pipeline.py." "python3, python3-pip" "~60 MB" "dnf install -y python3 python3-pip"; then
      run_priv "Instal Python 3" dnf install -y python3 python3-pip && INSTALLED+=("Python 3")
    fi
  elif [[ "${PKG_MGR}" == "pacman" && ${HAS_SUDO} -eq 1 ]]; then
    if ask_confirm "Python 3 & pip" "Dibutuhkan oleh build_pipeline.py." "python, python-pip" "~60 MB" "pacman -S --needed python python-pip"; then
      run_priv "Instal Python 3" pacman -S --needed --noconfirm python python-pip && INSTALLED+=("Python 3")
    fi
  else
    log_warn "Lewati instalasi otomatis Python 3 (pkg_mgr=${PKG_MGR}, has_sudo=${HAS_SUDO})."
  fi
fi

# ----------------------------- STEP 4: KiCad 10 -------------------------------
log_step "Pengecekan KiCad ${TARGET_KICAD_MAJOR} & kicad-cli"

KICAD_BIN=""
for cand in "${KICAD_CLI_PATH:-}" "$(command -v kicad-cli 2>/dev/null || true)" /usr/bin/kicad-cli /usr/local/bin/kicad-cli /opt/kicad/bin/kicad-cli /snap/bin/kicad-cli; do
  if [[ -n "${cand}" && -x "${cand}" ]]; then
    KICAD_BIN="${cand}"
    break
  fi
done

KICAD_VER=""
KICAD_MAJOR=0
if [[ -n "${KICAD_BIN}" ]]; then
  KICAD_VER="$("${KICAD_BIN}" --version 2>/dev/null | head -n1 | tr -d '\r' || true)"
  KICAD_MAJOR="$(printf '%s' "${KICAD_VER}" | sed -E 's/[^0-9]*([0-9]+).*/\1/' || echo 0)"
  if [[ "${KICAD_MAJOR}" -ge "${MIN_KICAD_MAJOR}" ]]; then
    log_ok "KiCad ${KICAD_MAJOR} terdeteksi: ${KICAD_VER} (${KICAD_BIN})"
  else
    log_warn "Ditemukan kicad-cli versi ${KICAD_VER:-unknown} di ${KICAD_BIN} (disarankan KiCad >= ${MIN_KICAD_MAJOR})."
  fi
else
  log_warn "kicad-cli (KiCad ${MIN_KICAD_MAJOR}+) tidak ditemukan."
fi

if [[ ${SKIP_KICAD} -eq 1 ]]; then
  log_info "[--skip-kicad] Melewati instalasi KiCad."
  SKIPPED+=("KiCad (--skip-kicad)")
elif [[ -z "${KICAD_BIN}" || "${KICAD_MAJOR}" -lt "${MIN_KICAD_MAJOR}" ]]; then
  if [[ "${PKG_MGR}" == "apt" && ${HAS_SUDO} -eq 1 ]]; then
    if [[ "${OS_ID}" == "ubuntu" || "${OS_ID}" == "linuxmint" || "${OS_ID}" == "pop" ]]; then
      if ask_confirm \
        "KiCad 10 (Official PPA)" \
        "Diperlukan agar backend PCB Creator Studio dapat menjalankan ekspor SVG native, ERC, DRC, dan Gerber via kicad-cli v10." \
        "ppa:kicad/kicad-10.0-releases -> kicad (termasuk kicad-cli), kicad-symbols, kicad-footprints, kicad-templates, kicad-packages3d" \
        "~1.5 - 2.5 GB" \
        "software-properties-common && add-apt-repository -y ppa:kicad/kicad-10.0-releases && apt-get update && apt-get install -y --install-recommends kicad"; then
        run_priv "Instal software-properties-common" apt-get install -y software-properties-common
        if run_priv "Tambahkan PPA resmi KiCad 10" add-apt-repository -y ppa:kicad/kicad-10.0-releases; then
          run_priv "Update apt index" apt-get update
          if run_priv "Instal KiCad 10 beserta library resmi" apt-get install -y --install-recommends kicad; then
            KICAD_BIN="$(command -v kicad-cli || true)"
            INSTALLED+=("KiCad 10 (${KICAD_BIN})")
          fi
        else
          log_warn "PPA kicad-10.0-releases gagal ditambahkan. Cek apakah rilis Ubuntu Anda (${OS_CODENAME:-unknown}) sudah didukung di https://www.kicad.org/download/ubuntu/."
        fi
      fi
    elif [[ "${OS_ID}" == "debian" ]]; then
      log_info "Distro Debian terdeteksi (codename=${OS_CODENAME:-unknown}). KiCad 10 tersedia via Debian backports/testing atau Flatpak."
      if ask_confirm \
        "KiCad (Debian apt)" \
        "Menginstal paket KiCad beserta kicad-cli dan library simbol/footprint resmi dari repositori Debian." \
        "kicad, kicad-symbols, kicad-footprints, kicad-templates" \
        "~1.0 - 2.0 GB" \
        "apt-get update && apt-get install -y --install-recommends kicad"; then
        run_priv "Update apt index" apt-get update
        if run_priv "Instal KiCad dari Debian repo" apt-get install -y --install-recommends kicad; then
          KICAD_BIN="$(command -v kicad-cli || true)"
          INSTALLED+=("KiCad (Debian apt)")
        fi
      fi
    fi
  elif [[ "${PKG_MGR}" == "dnf" && ${HAS_SUDO} -eq 1 ]]; then
    if ask_confirm "KiCad 10 (Fedora/dnf)" "Menyediakan kicad-cli + library simbol/footprint resmi." "kicad, kicad-packages3d (opsional)" "~1.5 GB" "dnf install -y kicad"; then
      run_priv "Instal KiCad via dnf" dnf install -y kicad && INSTALLED+=("KiCad (dnf)")
      KICAD_BIN="$(command -v kicad-cli || true)"
    fi
  elif [[ "${PKG_MGR}" == "pacman" && ${HAS_SUDO} -eq 1 ]]; then
    if ask_confirm "KiCad 10 (Arch/pacman)" "Menyediakan kicad-cli + library simbol/footprint resmi." "kicad, kicad-library" "~1.5 GB" "pacman -S --needed kicad kicad-library"; then
      run_priv "Instal KiCad via pacman" pacman -S --needed --noconfirm kicad kicad-library && INSTALLED+=("KiCad (pacman)")
      KICAD_BIN="$(command -v kicad-cli || true)"
    fi
  else
    log_warn "Tidak dapat menginstal KiCad ${TARGET_KICAD_MAJOR} otomatis di lingkungan ini (pkg_mgr=${PKG_MGR}, has_sudo=${HAS_SUDO})."
    log_info "Panduan manual: https://www.kicad.org/download/linux/ atau gunakan Flatpak: flatpak install flathub org.kicad.KiCad"
  fi
fi

# ----------------------------- STEP 5: npm Dependencies -----------------------
log_step "Pengecekan Dependensi Proyek npm (package.json)"

MISSING_NPM=""
NM_OK=0
if [[ -d "${REPO_ROOT}/node_modules" ]]; then
  if command -v node >/dev/null 2>&1 && [[ -f "${REPO_ROOT}/package.json" ]]; then
    MISSING_NPM="$(node -e "
      const fs = require('fs');
      const path = require('path');
      const pkg = JSON.parse(fs.readFileSync(path.join(process.argv[1], 'package.json'), 'utf8'));
      const deps = [...Object.keys(pkg.dependencies || {}), ...Object.keys(pkg.devDependencies || {})];
      const missing = deps.filter((d) => !fs.existsSync(path.join(process.argv[1], 'node_modules', d, 'package.json')));
      process.stdout.write(missing.join(', '));
    " "${REPO_ROOT}" 2>/dev/null || echo "__CHECK_ERR__")"
    if [[ -z "${MISSING_NPM}" ]]; then
      NM_OK=1
    fi
  else
    NM_MISSING_LIST=()
    for core_pkg in express react react-dom vite jszip dotenv lucide-react tsx typescript; do
      [[ -f "${REPO_ROOT}/node_modules/${core_pkg}/package.json" ]] || NM_MISSING_LIST+=("${core_pkg}")
    done
    if [[ ${#NM_MISSING_LIST[@]} -eq 0 ]]; then
      NM_OK=1
    else
      MISSING_NPM="${NM_MISSING_LIST[*]}"
    fi
  fi
else
  MISSING_NPM="direktori node_modules belum ada"
fi

if [[ ${NM_OK} -eq 1 ]]; then
  log_ok "node_modules lengkap (semua dependencies di package.json tersedia di ${REPO_ROOT}/node_modules)."
else
  log_warn "node_modules belum lengkap (kurang: ${MISSING_NPM})."
  if command -v npm >/dev/null 2>&1; then
    if ask_confirm \
      "Dependensi npm proyek" \
      "Diperlukan agar server Express, frontend React/Vite, JSZip, dan TypeScript dapat berjalan." \
      "Paket di package.json (express, react, vite, tailwindcss, lucide-react, jszip, dotenv, tsx, typescript)" \
      "~150 - 250 MB" \
      "npm --prefix \"${REPO_ROOT}\" install"; then
      if run_traced "Instal paket npm" npm --prefix "${REPO_ROOT}" install; then
        INSTALLED+=("npm dependencies (node_modules)")
      fi
    fi
  else
    log_err "npm tidak ditemukan sehingga package.json tidak dapat diinstal."
  fi
fi

# ----------------------------- STEP 6: atopile (Opsional) ---------------------
log_step "Pengecekan CLI Opsional: atopile"

ATOPILE_BIN=""
for cand in "${ATO_CLI_PATH:-}" "$(command -v ato 2>/dev/null || true)" "$(command -v atopile 2>/dev/null || true)" "${REPO_ROOT}/.venv/bin/ato" "${REPO_ROOT}/.venv/bin/atopile" "${HOME}/.local/bin/ato" "${HOME}/.local/bin/atopile"; do
  if [[ -n "${cand}" && -x "${cand}" ]]; then
    ATOPILE_BIN="${cand}"
    break
  fi
done

if [[ -n "${ATOPILE_BIN}" ]]; then
  log_ok "atopile terdeteksi: $("${ATOPILE_BIN}" --version 2>/dev/null | head -n1 || echo 'ok') (${ATOPILE_BIN})"
elif [[ ${SKIP_ATOPILE} -eq 1 ]]; then
  log_info "[--skip-atopile] Melewati atopile opsional."
  SKIPPED+=("atopile (--skip-atopile)")
else
  log_info "atopile belum terpasang (opsional — file ato.yaml/main.ato/modules/*.ato tetap digenerate 1:1 tanpa ato CLI)."
  if command -v uv >/dev/null 2>&1; then
    if ask_confirm \
      "atopile CLI (via uv tool)" \
      "Disarankan untuk menjalankan \`ato build\` native (^0.16.0) di dalam folder proyek." \
      "atopile (isolated tool oleh uv)" \
      "~80 - 150 MB" \
      "uv tool install atopile"; then
      if run_traced "Instal atopile (uv)" uv tool install atopile; then
        ATOPILE_BIN="$(command -v ato 2>/dev/null || command -v atopile 2>/dev/null || ([[ -x "${HOME}/.local/bin/ato" ]] && echo "${HOME}/.local/bin/ato") || echo "${HOME}/.local/bin/atopile")"
        INSTALLED+=("atopile (uv)")
      fi
    fi
  elif command -v pipx >/dev/null 2>&1; then
    if ask_confirm \
      "atopile CLI (Opsional via pipx)" \
      "Digunakan jika ingin menjalankan \`ato build\` native (^0.16.0) di dalam folder proyek (aman untuk PEP 668 / Python 3.11+)." \
      "atopile (isolated virtualenv oleh pipx)" \
      "~80 - 150 MB" \
      "pipx install atopile"; then
      if run_traced "Instal atopile (pipx)" pipx install atopile; then
        ATOPILE_BIN="$(command -v ato 2>/dev/null || command -v atopile 2>/dev/null || ([[ -x "${HOME}/.local/bin/ato" ]] && echo "${HOME}/.local/bin/ato") || echo "${HOME}/.local/bin/atopile")"
        INSTALLED+=("atopile (pipx)")
      fi
    fi
  elif [[ -n "${PY_BIN}" ]] && "${PY_BIN}" -m venv --help >/dev/null 2>&1; then
    VENV_DIR="${REPO_ROOT}/.venv"
    if ask_confirm \
      "atopile CLI (Opsional via .venv proyek)" \
      "Python sistem memakai proteksi PEP 668 (externally-managed). Instalasi dilakukan aman di virtualenv terisolasi tanpa mengubah Python sistem." \
      "atopile (di ${VENV_DIR})" \
      "~80 - 150 MB" \
      "${PY_BIN} -m venv \"${VENV_DIR}\" && \"${VENV_DIR}/bin/pip\" install atopile"; then
      if [[ ! -x "${VENV_DIR}/bin/pip" ]]; then
        run_traced "Membuat virtualenv ${VENV_DIR}" "${PY_BIN}" -m venv "${VENV_DIR}"
      fi
      if [[ -x "${VENV_DIR}/bin/pip" ]]; then
        if run_traced "Instal atopile di .venv" "${VENV_DIR}/bin/pip" install atopile; then
          if [[ -x "${VENV_DIR}/bin/ato" ]]; then
            ATOPILE_BIN="${VENV_DIR}/bin/ato"
          else
            ATOPILE_BIN="${VENV_DIR}/bin/atopile"
          fi
          INSTALLED+=("atopile (.venv)")
        fi
      else
        log_warn "pip di dalam ${VENV_DIR} tidak tersedia. Pastikan paket 'python3-venv' sudah terpasang (sudo apt install python3-venv)."
      fi
    fi
  else
    log_info "uv, pipx, maupun python3-venv belum tersedia; atopile opsional dilewati. (Pasang nanti: curl -LsSf https://astral.sh/uv/install.sh | sh && uv tool install atopile)"
    SKIPPED+=("atopile (uv/pipx/python3-venv tidak tersedia)")
  fi
fi

# ----------------------------- STEP 7: Konfigurasi .env & Ringkasan -----------
log_step "Konfigurasi .env & Verifikasi Akhir"

if [[ -n "${KICAD_BIN}" && ${CHECK_ONLY} -eq 0 ]]; then
  update_env_var "KICAD_CLI_PATH" "${KICAD_BIN}"
elif [[ -n "${KICAD_BIN}" && ${CHECK_ONLY} -eq 1 ]]; then
  log_info "[check-only] Akan menulis KICAD_CLI_PATH=\"${KICAD_BIN}\" ke .env pada mode instalasi penuh."
fi

if [[ -n "${ATOPILE_BIN}" && ${CHECK_ONLY} -eq 0 ]]; then
  update_env_var "ATO_CLI_PATH" "${ATOPILE_BIN}"
elif [[ -n "${ATOPILE_BIN}" && ${CHECK_ONLY} -eq 1 ]]; then
  log_info "[check-only] Akan menulis ATO_CLI_PATH=\"${ATOPILE_BIN}\" ke .env pada mode instalasi penuh."
fi

# Verifikasi direktori library resmi KiCad (dibutuhkan untuk build ketat tanpa fallback palsu)
SYM_DIR=""
FP_DIR=""
for d in "${KICAD_SYMBOL_DIR:-}" /usr/share/kicad/symbols /usr/local/share/kicad/symbols; do
  if [[ -n "${d}" && -d "${d}" ]]; then SYM_DIR="${d}"; break; fi
done
for d in "${KICAD_FOOTPRINT_DIR:-}" /usr/share/kicad/footprints /usr/local/share/kicad/footprints; do
  if [[ -n "${d}" && -d "${d}" ]]; then FP_DIR="${d}"; break; fi
done
if [[ -n "${SYM_DIR}" && -n "${FP_DIR}" ]]; then
  log_ok "Library KiCad lengkap: symbols=${SYM_DIR}, footprints=${FP_DIR}"
else
  log_warn "Direktori library KiCad belum lengkap (symbols=${SYM_DIR:-TIDAK ADA}, footprints=${FP_DIR:-TIDAK ADA}). Pasang kicad-symbols & kicad-footprints untuk build ketat."
fi

# Cek status GEMINI_API_KEY tanpa pernah mencetak nilainya ke log
ENV_FILE_CHECK="${REPO_ROOT}/.env"
if [[ -f "${ENV_FILE_CHECK}" ]]; then
  GKEY_VAL="$(grep -E '^GEMINI_API_KEY=' "${ENV_FILE_CHECK}" | head -n1 | cut -d'=' -f2- | tr -d '"' | tr -d "'" | tr -d ' \r' || true)"
  if [[ -n "${GKEY_VAL}" && "${GKEY_VAL}" != "MY_GEMINI_API_KEY" ]]; then
    log_ok "GEMINI_API_KEY terkonfigurasi di .env (nilai disembunyikan)."
  else
    log_warn "GEMINI_API_KEY belum diisi di .env — fitur AI Agent & PDF Datasheet memerlukan key ini saat dijalankan lokal."
  fi
else
  log_warn "File .env belum ada (salin .env.example ke .env lalu isi GEMINI_API_KEY untuk AI Agent)."
fi

# Verifikasi akhir cepat
echo ""
log_info "================ RINGKASAN VERIFIKASI ================"
command -v node >/dev/null 2>&1    && log_info "  node      : $(node -v)" || log_info "  node      : TIDAK ADA"
command -v npm >/dev/null 2>&1     && log_info "  npm       : $(npm -v)"  || log_info "  npm       : TIDAK ADA"
command -v python3 >/dev/null 2>&1 && log_info "  python3   : $(python3 --version 2>&1)" || log_info "  python3   : TIDAK ADA"
if [[ -n "${KICAD_BIN}" ]]; then
  log_info "  kicad-cli : $("${KICAD_BIN}" --version 2>/dev/null | head -n1) (${KICAD_BIN})"
else
  log_info "  kicad-cli : TIDAK ADA (target: KiCad ${MIN_KICAD_MAJOR}+)"
fi
log_info "  libraries : sym=${SYM_DIR:-TIDAK ADA} | fp=${FP_DIR:-TIDAK ADA}"
if [[ -n "${ATOPILE_BIN}" ]]; then
  log_info "  atopile   : ${ATOPILE_BIN}"
else
  log_info "  atopile   : tidak terpasang (opsional)"
fi
log_info "  installed : ${#INSTALLED[@]} | skipped: ${#SKIPPED[@]} | warnings: ${#WARNINGS[@]} | errors: ${#ERRORS[@]}"
log_info "  log file  : ${LOG_FILE}"
log_info "======================================================"

if [[ ${#ERRORS[@]} -gt 0 ]]; then
  echo ""
  log_warn "Ditemukan ${#ERRORS[@]} error. Langkah debugging cepat:"
  log_warn "  1. Buka file log: ${LOG_FILE}"
  log_warn "  2. Cari baris '[ERROR]' atau 'exit=' untuk melihat perintah persis yang gagal."
  log_warn "  3. Jika error terkait jaringan/PPA, pastikan koneksi internet aktif & versi Ubuntu/Debian didukung."
  exit 1
fi

log_ok "Selesai! Jalankan aplikasi dengan: npm run dev"
exit 0
