# ==============================================================================
# PCB Creator Studio — Windows Dependency Checker & Interactive Installer
# Target: KiCad 10 + Node.js 22+ (node:sqlite) + Python 3 + npm packages
#         (+ optional atopile CLI)
#
# Fitur:
#   - Pengecekan dependensi detail (OS, admin, disk, jaringan, PATH, KiCad 10)
#   - Deteksi cerdas KiCad 10 di Program Files, Program Files (x86), AppData, & .env
#   - Konfirmasi interaktif SEBELUM menginstal setiap paket/library (info jelas)
#   - Logging step-by-step lengkap ke konsol & logs\install_YYYYMMDD_HHMMSS.log
#   - Mudah di-trace: mencatat perintah, exit code, stdout/stderr, dan saran perbaikan
#
# Pemakaian (PowerShell):
#   .\scripts\install.ps1                # Cek + instal interaktif (tanya dulu)
#   .\scripts\install.ps1 -CheckOnly     # Audit saja, tanpa mengubah sistem
#   .\scripts\install.ps1 -SkipKiCad     # Lewati pengecekan instalasi KiCad 10
#   .\scripts\install.ps1 -SkipAtopile   # Lewati atopile opsional
#   .\scripts\install.ps1 -Yes           # Auto-konfirmasi semua prompt
# ==============================================================================

[CmdletBinding()]
param(
    [switch]$CheckOnly,
    [switch]$Yes,
    [switch]$SkipKiCad,
    [switch]$SkipAtopile,
    [string]$LogDir = ""
)

$ErrorActionPreference = "Continue"
Set-StrictMode -Version Latest

# ------------------------- Konfigurasi & Logging ------------------------------
$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoRoot  = (Resolve-Path (Join-Path $ScriptDir "..")).Path
if ([string]::IsNullOrWhiteSpace($LogDir)) {
    $LogDir = Join-Path $RepoRoot "logs"
}
if (-not (Test-Path $LogDir)) {
    New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
}

$Timestamp = Get-Date -Format "yyyyMMdd_HHmmss"
$LogFile   = Join-Path $LogDir "install_$Timestamp.log"
"" | Out-File -FilePath $LogFile -Encoding utf8

$MinKiCadMajor    = 9
$TargetKiCadMajor = 10
$MinNodeMajor     = 22
$TotalSteps       = 7
$script:CurrentStep = 0
$script:Errors    = New-Object System.Collections.Generic.List[string]
$script:Warnings  = New-Object System.Collections.Generic.List[string]
$script:Installed = New-Object System.Collections.Generic.List[string]
$script:Skipped   = New-Object System.Collections.Generic.List[string]

function Write-Log {
    param(
        [ValidateSet("INFO","OK","WARN","ERROR","CMD","STEP")]
        [string]$Level,
        [string]$Message
    )
    $ts = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
    $line = "[$ts] [$($Level.PadRight(5))] $Message"
    Add-Content -Path $LogFile -Value $line -Encoding utf8

    $color = switch ($Level) {
        "INFO"  { "Cyan" }
        "OK"    { "Green" }
        "WARN"  { "Yellow" }
        "ERROR" { "Red" }
        "CMD"   { "DarkGray" }
        "STEP"  { "Blue" }
    }
    Write-Host $line -ForegroundColor $color

    if ($Level -eq "WARN")  { $script:Warnings.Add($Message) | Out-Null }
    if ($Level -eq "ERROR") { $script:Errors.Add($Message) | Out-Null }
}

function Write-Step {
    param([string]$Title)
    $script:CurrentStep++
    Add-Content -Path $LogFile -Value "`n============================================================" -Encoding utf8
    Write-Host ""
    Write-Log -Level "STEP" -Message "[STEP $($script:CurrentStep)/$TotalSteps] $Title"
}

function Invoke-TracedCommand {
    param(
        [string]$Description,
        [string]$FilePath,
        [string[]]$Arguments = @()
    )
    $cmdText = "$FilePath $($Arguments -join ' ')"
    Write-Log -Level "CMD" -Message "$Description -> $cmdText"
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $exitCode = -1
    $outputText = ""

    try {
        $output = & $FilePath @Arguments 2>&1
        $exitCode = $LASTEXITCODE
        if ($null -eq $exitCode) { $exitCode = 0 }
        $outputText = ($output | Out-String)
        if ($outputText) {
            Write-Host $outputText.TrimEnd()
        }
    } catch {
        $outputText = $_.Exception.ToString()
        $exitCode = 1
        Write-Host $outputText -ForegroundColor Red
    }

    $sw.Stop()
    $elapsedSec = [Math]::Round($sw.Elapsed.TotalSeconds, 1)

    $traceBlock = @(
        "--- OUTPUT START ($Description, exit=$exitCode, elapsed=${elapsedSec}s) ---",
        $outputText.TrimEnd(),
        "--- OUTPUT END ($Description) ---"
    ) -join "`r`n"
    Add-Content -Path $LogFile -Value $traceBlock -Encoding utf8

    if ($exitCode -ne 0) {
        Write-Log -Level "ERROR" -Message "GAGAL: $Description (exit code=$exitCode, durasi=${elapsedSec}s). Cek detail di $LogFile"
        return $false
    }
    Write-Log -Level "OK" -Message "SELESAI: $Description (exit code=0, durasi=${elapsedSec}s)"
    return $true
}

function Confirm-Install {
    param(
        [string]$Title,
        [string]$Reason,
        [string]$Packages,
        [string]$EstimatedSize,
        [string]$CommandPreview
    )
    $banner = @(
        "------------------------------------------------------------",
        "KONFIRMASI INSTALASI: $Title",
        "  Alasan        : $Reason",
        "  Paket/Library : $Packages",
        "  Estimasi      : $EstimatedSize",
        "  Perintah      : $CommandPreview",
        "------------------------------------------------------------"
    ) -join "`r`n"

    Write-Host "`n$banner" -ForegroundColor White
    Add-Content -Path $LogFile -Value "`n$banner" -Encoding utf8

    if ($CheckOnly) {
        Write-Log -Level "INFO" -Message "[CheckOnly] Melewati instalasi '$Title'."
        $script:Skipped.Add("$Title (CheckOnly)") | Out-Null
        return $false
    }
    if ($Yes) {
        Write-Log -Level "INFO" -Message "[-Yes] Mengonfirmasi otomatis instalasi '$Title'."
        return $true
    }

    while ($true) {
        $ans = Read-Host "Lanjutkan instalasi '$Title'? [y/N]"
        Add-Content -Path $LogFile -Value "[PROMPT] $Title -> jawaban user: '$ans'" -Encoding utf8
        switch ($ans.Trim().ToLowerInvariant()) {
            { $_ -in @("y","yes","ya") } { return $true }
            { $_ -in @("","n","no","tidak") } {
                Write-Log -Level "INFO" -Message "User memilih MELEWATI instalasi '$Title'."
                $script:Skipped.Add("$Title (dilewati user)") | Out-Null
                return $false
            }
            default { Write-Host "Masukkan 'y' untuk lanjut atau 'n' untuk melewati." -ForegroundColor Yellow }
        }
    }
}

function Find-KiCadCli {
    $candidates = New-Object System.Collections.Generic.List[string]

    if ($env:KICAD_CLI_PATH) { $candidates.Add($env:KICAD_CLI_PATH.Trim('"')) }

    $cmd = Get-Command "kicad-cli.exe" -ErrorAction SilentlyContinue
    if ($cmd) { $candidates.Add($cmd.Source) }
    $cmd2 = Get-Command "kicad-cli" -ErrorAction SilentlyContinue
    if ($cmd2) { $candidates.Add($cmd2.Source) }

    $roots = @(
        (Join-Path $env:ProgramFiles "KiCad"),
        (Join-Path ${env:ProgramFiles(x86)} "KiCad"),
        (Join-Path $env:LOCALAPPDATA "Programs\KiCad")
    ) | Where-Object { $_ -and (Test-Path $_) }

    foreach ($root in $roots) {
        $subDirs = Get-ChildItem -Path $root -Directory -ErrorAction SilentlyContinue | Sort-Object Name -Descending
        foreach ($d in $subDirs) {
            $exe = Join-Path $d.FullName "bin\kicad-cli.exe"
            if (Test-Path $exe) { $candidates.Add($exe) }
        }
    }

    $seen = @{}
    $fallback = $null
    foreach ($bin in $candidates) {
        if (-not $bin -or $seen.ContainsKey($bin)) { continue }
        $seen[$bin] = $true
        if (-not (Test-Path $bin)) { continue }
        try {
            $ver = (& $bin --version 2>$null | Select-Object -First 1).ToString().Trim()
            $maj = 0
            if ($ver -match "(\d+)\.(\d+)") { $maj = [int]$Matches[1] }
            $obj = [PSCustomObject]@{ Path = $bin; Version = $ver; Major = $maj }
            if ($maj -eq $TargetKiCadMajor) { return $obj }
            if ($null -eq $fallback) { $fallback = $obj }
        } catch {
            Write-Log -Level "WARN" -Message "Gagal membaca versi dari $bin : $($_.Exception.Message)"
        }
    }
    return $fallback
}

function Set-DotEnvVar {
    param([string]$Key, [string]$Value)
    $envPath = Join-Path $RepoRoot ".env"
    $examplePath = Join-Path $RepoRoot ".env.example"
    if (-not (Test-Path $envPath)) {
        if (Test-Path $examplePath) {
            Copy-Item -Path $examplePath -Destination $envPath -Force
            Write-Log -Level "INFO" -Message "Membuat .env dari .env.example"
        } else {
            "" | Out-File -FilePath $envPath -Encoding utf8
            Write-Log -Level "INFO" -Message "Membuat file .env baru"
        }
    }
    $lines = Get-Content -Path $envPath -ErrorAction SilentlyContinue
    if ($null -eq $lines) { $lines = @() }
    $filtered = @($lines | Where-Object { $_ -notmatch "^$([regex]::Escape($Key))=" })
    $filtered += "$Key=`"$Value`""
    # Write UTF-8 WITHOUT BOM so dotenv parses the first key (e.g. GEMINI_API_KEY) reliably on PowerShell 5.1
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllLines($envPath, $filtered, $utf8NoBom)
    Write-Log -Level "OK" -Message "Menyimpan $Key=`"$Value`" ke $envPath"
}

function Refresh-SessionPath {
    $machinePath = [System.Environment]::GetEnvironmentVariable("Path", "Machine")
    $userPath    = [System.Environment]::GetEnvironmentVariable("Path", "User")
    $env:Path    = "$machinePath;$userPath"
}

# ==============================================================================
# MULAI AUDIT & INSTALASI
# ==============================================================================
try {
    Write-Log -Level "INFO" -Message "PCB Creator Studio — Installer Windows (Target: KiCad $TargetKiCadMajor)"
    Write-Log -Level "INFO" -Message "Root proyek : $RepoRoot"
    Write-Log -Level "INFO" -Message "File log    : $LogFile"
    Write-Log -Level "INFO" -Message "Mode        : CheckOnly=$CheckOnly, Yes=$Yes, SkipKiCad=$SkipKiCad, SkipAtopile=$SkipAtopile"

    # ----------------------------- STEP 1: Sistem -----------------------------
    Write-Step "Audit Windows, Hak Akses, Ruang Disk, dan Package Manager"

    $os = Get-CimInstance Win32_OperatingSystem -ErrorAction SilentlyContinue
    if ($os) {
        Write-Log -Level "INFO" -Message "OS          : $($os.Caption) (Build $($os.BuildNumber), $($os.OSArchitecture))"
    }
    Write-Log -Level "INFO" -Message "PowerShell  : $($PSVersionTable.PSVersion)"

    $identity  = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    $isAdmin   = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    Write-Log -Level "INFO" -Message "User        : $($identity.Name) (Administrator=$isAdmin)"
    if (-not $isAdmin) {
        Write-Log -Level "INFO" -Message "Tip: winget dapat memasang paket per-user atau meminta UAC prompt saat instalasi sistem."
    }

    $driveLetter = (Split-Path -Qualifier $RepoRoot).TrimEnd(':')
    $psDrive = Get-PSDrive -Name $driveLetter -ErrorAction SilentlyContinue
    if ($psDrive) {
        $freeGB = [Math]::Round($psDrive.Free / 1GB, 1)
        Write-Log -Level "INFO" -Message "Ruang disk  : $freeGB GB tersedia di drive ${driveLetter}:"
        if ($freeGB -lt 3.0) {
            Write-Log -Level "WARN" -Message "Ruang disk kurang dari 3.0 GB ($freeGB GB). KiCad 10 + library resmi membutuhkan ~1.5–2.5 GB."
        }
    }

    $hasWinget = $null -ne (Get-Command "winget" -ErrorAction SilentlyContinue)
    $hasChoco  = $null -ne (Get-Command "choco"  -ErrorAction SilentlyContinue)
    Write-Log -Level "INFO" -Message "Pkg manager : winget=$hasWinget, choco=$hasChoco"
    if (-not $hasWinget -and -not $hasChoco) {
        Write-Log -Level "WARN" -Message "winget maupun choco tidak ditemukan. Instalasi otomatis tidak tersedia; gunakan 'App Installer' dari Microsoft Store."
    }

    try {
        $null = Invoke-WebRequest -Uri "https://registry.npmjs.org/" -Method Head -TimeoutSec 5 -UseBasicParsing -ErrorAction Stop
        Write-Log -Level "OK" -Message "Koneksi jaringan ke registry.npmjs.org OK."
    } catch {
        Write-Log -Level "WARN" -Message "Tidak dapat menjangkau https://registry.npmjs.org/ (cek internet/proxy/firewall)."
    }

    # ----------------------------- STEP 2: Node.js ----------------------------
    Write-Step "Pengecekan Node.js (>= $MinNodeMajor untuk node:sqlite) & npm"

    $nodeOk = $false
    $nodeCmd = Get-Command "node" -ErrorAction SilentlyContinue
    if ($nodeCmd) {
        $nodeVer = (& node -v 2>$null).Trim()
        $nodeMajor = 0
        if ($nodeVer -match "^v(\d+)") { $nodeMajor = [int]$Matches[1] }
        Write-Log -Level "INFO" -Message "Node.js terdeteksi: $nodeVer ($($nodeCmd.Source))"
        if ($nodeMajor -ge $MinNodeMajor) {
            & node -e "import('node:sqlite').then(() => process.exit(0)).catch(() => process.exit(1))" 2>$null
            if ($LASTEXITCODE -eq 0) {
                Write-Log -Level "OK" -Message "Modul built-in 'node:sqlite' tersedia dan siap dipakai."
                $nodeOk = $true
            } else {
                Write-Log -Level "WARN" -Message "Node $nodeVer tidak menyediakan 'node:sqlite'. Disarankan Node.js 22 LTS terbaru."
            }
        } else {
            Write-Log -Level "WARN" -Message "Node.js $nodeVer terlalu lama (butuh >= v$MinNodeMajor.x)."
        }
    } else {
        Write-Log -Level "WARN" -Message "Node.js tidak ditemukan di PATH."
    }

    if (-not $nodeOk -and $hasWinget) {
        $ok = Confirm-Install `
            -Title "Node.js 22 LTS & npm" `
            -Reason "Backend Express memakai modul built-in 'node:sqlite' (Node >= 22) dan Vite untuk frontend." `
            -Packages "OpenJS.NodeJS.LTS (mencakup node.exe + npm)" `
            -EstimatedSize "~90 MB" `
            -CommandPreview "winget install -e --id OpenJS.NodeJS.LTS --accept-source-agreements --accept-package-agreements"
        if ($ok) {
            $res = Invoke-TracedCommand -Description "Instal Node.js LTS via winget" -FilePath "winget" -Arguments @("install","-e","--id","OpenJS.NodeJS.LTS","--accept-source-agreements","--accept-package-agreements")
            if ($res) {
                Refresh-SessionPath
                $script:Installed.Add("Node.js LTS (winget)") | Out-Null
            }
        }
    }

    # ----------------------------- STEP 3: Python 3 ---------------------------
    Write-Step "Pengecekan Python 3 (untuk build_pipeline.py & atopile opsional)"

    $pyCmd = Get-Command "python" -ErrorAction SilentlyContinue
    if (-not $pyCmd) { $pyCmd = Get-Command "python3" -ErrorAction SilentlyContinue }
    if ($pyCmd) {
        $pyVer = (& $pyCmd.Source --version 2>&1 | Out-String).Trim()
        Write-Log -Level "OK" -Message "Python terdeteksi: $pyVer ($($pyCmd.Source))"
    } else {
        Write-Log -Level "WARN" -Message "Python 3 tidak ditemukan di PATH."
        if ($hasWinget) {
            $ok = Confirm-Install `
                -Title "Python 3.12" `
                -Reason "Dibutuhkan oleh skrip build_pipeline.py dan CLI opsional atopile." `
                -Packages "Python.Python.3.12 (mencakup python.exe + pip)" `
                -EstimatedSize "~100 MB" `
                -CommandPreview "winget install -e --id Python.Python.3.12 --accept-source-agreements --accept-package-agreements"
            if ($ok) {
                $res = Invoke-TracedCommand -Description "Instal Python 3.12 via winget" -FilePath "winget" -Arguments @("install","-e","--id","Python.Python.3.12","--accept-source-agreements","--accept-package-agreements")
                if ($res) {
                    Refresh-SessionPath
                    $pyCmd = Get-Command "python" -ErrorAction SilentlyContinue
                    $script:Installed.Add("Python 3.12 (winget)") | Out-Null
                }
            }
        }
    }

    # ----------------------------- STEP 4: KiCad 10 ---------------------------
    Write-Step "Pengecekan KiCad $TargetKiCadMajor & kicad-cli.exe"

    $kicadInfo = Find-KiCadCli
    if ($kicadInfo) {
        if ($kicadInfo.Major -ge $MinKiCadMajor) {
            Write-Log -Level "OK" -Message "KiCad $($kicadInfo.Major) terdeteksi: v$($kicadInfo.Version) ($($kicadInfo.Path))"
        } else {
            Write-Log -Level "WARN" -Message "Ditemukan KiCad v$($kicadInfo.Version) di $($kicadInfo.Path) (disarankan KiCad >= $MinKiCadMajor)."
        }
    } else {
        Write-Log -Level "WARN" -Message "kicad-cli.exe (KiCad $MinKiCadMajor+) tidak ditemukan di PATH maupun Program Files\KiCad."
    }

    if ($SkipKiCad) {
        Write-Log -Level "INFO" -Message "[-SkipKiCad] Melewati instalasi KiCad."
        $script:Skipped.Add("KiCad (-SkipKiCad)") | Out-Null
    } elseif ($null -eq $kicadInfo -or $kicadInfo.Major -lt $MinKiCadMajor) {
        if ($hasWinget) {
            $ok = Confirm-Install `
                -Title "KiCad 10 (Lengkap + Library Resmi)" `
                -Reason "Diperlukan agar backend dapat menjalankan ekspor SVG native, ERC, DRC, dan Gerber via kicad-cli v10." `
                -Packages "KiCad.KiCad (mencakup kicad-cli.exe, Eeschema, Pcbnew, library simbol/footprint/templates resmi)" `
                -EstimatedSize "~1.5 - 2.5 GB" `
                -CommandPreview "winget install -e --id KiCad.KiCad --accept-source-agreements --accept-package-agreements"
            if ($ok) {
                $res = Invoke-TracedCommand -Description "Instal KiCad 10 via winget" -FilePath "winget" -Arguments @("install","-e","--id","KiCad.KiCad","--accept-source-agreements","--accept-package-agreements")
                if ($res) {
                    Refresh-SessionPath
                    $kicadInfo = Find-KiCadCli
                    $script:Installed.Add("KiCad (winget)") | Out-Null
                }
            }
        } else {
            Write-Log -Level "WARN" -Message "Instal KiCad 10 manual dari https://www.kicad.org/download/windows/ lalu jalankan ulang skrip ini."
        }
    }

    # Opsional: tawarkan menambahkan folder bin KiCad ke User PATH agar kicad-cli bisa dipanggil langsung
    if ($kicadInfo -and -not $CheckOnly) {
        $kicadBinDir = Split-Path -Parent $kicadInfo.Path
        $userPath = [string][System.Environment]::GetEnvironmentVariable("Path", "User")
        if ($userPath -notlike "*$kicadBinDir*") {
            $addPathOk = Confirm-Install `
                -Title "Tambahkan KiCad bin ke User PATH" `
                -Reason "Memudahkan perintah 'kicad-cli' dipanggil langsung dari Command Prompt atau PowerShell mana pun." `
                -Packages "Perubahan variabel User PATH saja (tanpa download)" `
                -EstimatedSize "0 MB" `
                -CommandPreview "Tambah '$kicadBinDir' ke User PATH"
            if ($addPathOk) {
                $newPath = if ([string]::IsNullOrWhiteSpace($userPath)) { $kicadBinDir } else { "$userPath;$kicadBinDir" }
                [System.Environment]::SetEnvironmentVariable("Path", $newPath, "User")
                $env:Path = "$env:Path;$kicadBinDir"
                Write-Log -Level "OK" -Message "Menambahkan '$kicadBinDir' ke User PATH."
            }
        }
    }

    # ----------------------------- STEP 5: npm packages -----------------------
    Write-Step "Pengecekan Dependensi Proyek npm (package.json)"

    $nmPath = Join-Path $RepoRoot "node_modules"
    $pkgJsonPath = Join-Path $RepoRoot "package.json"
    $nmOk = $false
    $missingDeps = @()
    if (Test-Path $nmPath) {
        if (Test-Path $pkgJsonPath) {
            try {
                $pkgObj = Get-Content -Path $pkgJsonPath -Raw -Encoding utf8 | ConvertFrom-Json
                if ($pkgObj.dependencies) {
                    foreach ($prop in $pkgObj.dependencies.PSObject.Properties) {
                        $depPkg = Join-Path $nmPath (Join-Path $prop.Name "package.json")
                        if (-not (Test-Path $depPkg)) {
                            $missingDeps += $prop.Name
                        }
                    }
                }
                if ($pkgObj.devDependencies) {
                    foreach ($prop in $pkgObj.devDependencies.PSObject.Properties) {
                        $depPkg = Join-Path $nmPath (Join-Path $prop.Name "package.json")
                        if (-not (Test-Path $depPkg)) {
                            $missingDeps += $prop.Name
                        }
                    }
                }
                if ($missingDeps.Count -eq 0) { $nmOk = $true }
            } catch {
                $missingDeps += "gagal membaca package.json ($($_.Exception.Message))"
            }
        } else {
            foreach ($core in @("express","react","react-dom","vite","jszip","dotenv","lucide-react","tsx","typescript")) {
                if (-not (Test-Path (Join-Path $nmPath "$core\package.json"))) {
                    $missingDeps += $core
                }
            }
            if ($missingDeps.Count -eq 0) { $nmOk = $true }
        }
    } else {
        $missingDeps += "direktori node_modules belum ada"
    }

    if ($nmOk) {
        Write-Log -Level "OK" -Message "node_modules lengkap (semua dependencies di package.json tersedia di $nmPath)."
    } else {
        Write-Log -Level "WARN" -Message "node_modules belum lengkap (kurang: $($missingDeps -join ', '))."
        $npmCmd = Get-Command "npm" -ErrorAction SilentlyContinue
        if ($npmCmd) {
            $ok = Confirm-Install `
                -Title "Dependensi npm proyek" `
                -Reason "Diperlukan agar server Express, frontend React/Vite, JSZip, dan TypeScript berjalan." `
                -Packages "Paket di package.json (express, react, vite, tailwindcss, lucide-react, jszip, dotenv, tsx, typescript)" `
                -EstimatedSize "~150 - 250 MB" `
                -CommandPreview "npm --prefix `"$RepoRoot`" install"
            if ($ok) {
                $res = Invoke-TracedCommand -Description "Instal paket npm" -FilePath $npmCmd.Source -Arguments @("--prefix",$RepoRoot,"install")
                if ($res) { $script:Installed.Add("npm dependencies (node_modules)") | Out-Null }
            }
        } else {
            Write-Log -Level "ERROR" -Message "npm tidak ditemukan sehingga package.json tidak dapat diinstal."
        }
    }

    # ----------------------------- STEP 6: atopile (Opsional) -----------------
    Write-Step "Pengecekan CLI Opsional: atopile"

    $atopileBin = ""
    $atoCandidates = New-Object System.Collections.Generic.List[string]
    if ($env:ATO_CLI_PATH) { $atoCandidates.Add($env:ATO_CLI_PATH.Trim('"')) }
    foreach ($name in @("ato.exe", "ato", "atopile.exe", "atopile")) {
        $c = Get-Command $name -ErrorAction SilentlyContinue
        if ($c) { $atoCandidates.Add($c.Source) }
    }
    $atoCandidates.Add((Join-Path $RepoRoot ".venv\Scripts\ato.exe"))
    $atoCandidates.Add((Join-Path $RepoRoot ".venv\Scripts\atopile.exe"))
    $atoCandidates.Add((Join-Path $env:USERPROFILE ".local\bin\ato.exe"))
    $atoCandidates.Add((Join-Path $env:USERPROFILE ".local\bin\atopile.exe"))
    foreach ($cand in $atoCandidates) {
        if ($cand -and (Test-Path $cand)) {
            $atopileBin = $cand
            break
        }
    }

    if ($atopileBin) {
        $atoVer = (& $atopileBin --version 2>$null | Select-Object -First 1)
        Write-Log -Level "OK" -Message "atopile terdeteksi: $atoVer ($atopileBin)"
    } elseif ($SkipAtopile) {
        Write-Log -Level "INFO" -Message "[-SkipAtopile] Melewati atopile opsional."
        $script:Skipped.Add("atopile (-SkipAtopile)") | Out-Null
    } elseif ($null -ne (Get-Command "uv" -ErrorAction SilentlyContinue)) {
        Write-Log -Level "INFO" -Message "atopile belum terpasang (opsional — file ato.yaml/main.ato/modules/*.ato tetap digenerate 1:1 tanpa ato CLI)."
        $ok = Confirm-Install `
            -Title "atopile CLI (via uv tool)" `
            -Reason "Disarankan untuk menjalankan 'ato build' native (^0.16.0) di dalam folder proyek." `
            -Packages "atopile (isolated tool oleh uv)" `
            -EstimatedSize "~80 - 150 MB" `
            -CommandPreview "uv tool install atopile"
        if ($ok) {
            $res = Invoke-TracedCommand -Description "Instal atopile (uv)" -FilePath "uv" -Arguments @("tool","install","atopile")
            if ($res) {
                Refresh-SessionPath
                $found = Get-Command "ato.exe" -ErrorAction SilentlyContinue
                if (-not $found) { $found = Get-Command "ato" -ErrorAction SilentlyContinue }
                $atopileBin = if ($found) { $found.Source } else { Join-Path $env:USERPROFILE ".local\bin\ato.exe" }
                $script:Installed.Add("atopile (uv)") | Out-Null
            }
        }
    } elseif ($null -ne (Get-Command "pipx" -ErrorAction SilentlyContinue)) {
        $ok = Confirm-Install `
            -Title "atopile CLI (via pipx)" `
            -Reason "Menjalankan 'ato build' native (^0.16.0) di environment terisolasi." `
            -Packages "atopile (isolated venv oleh pipx)" `
            -EstimatedSize "~80 - 150 MB" `
            -CommandPreview "pipx install atopile"
        if ($ok) {
            $res = Invoke-TracedCommand -Description "Instal atopile (pipx)" -FilePath "pipx" -Arguments @("install","atopile")
            if ($res) {
                Refresh-SessionPath
                $found = Get-Command "ato.exe" -ErrorAction SilentlyContinue
                $atopileBin = if ($found) { $found.Source } else { Join-Path $env:USERPROFILE ".local\bin\ato.exe" }
                $script:Installed.Add("atopile (pipx)") | Out-Null
            }
        }
    } elseif ($pyCmd) {
        Write-Log -Level "INFO" -Message "atopile belum terpasang (uv/pipx belum ada — fallback aman ke pip --user)."
        $ok = Confirm-Install `
            -Title "atopile CLI (Opsional via pip)" `
            -Reason "Digunakan untuk menjalankan 'ato build' / 'ato add' secara lokal." `
            -Packages "atopile (Python package via pip)" `
            -EstimatedSize "~80 - 150 MB" `
            -CommandPreview "$($pyCmd.Source) -m pip install --user atopile"
        if ($ok) {
            $res = Invoke-TracedCommand -Description "Instal atopile via pip" -FilePath $pyCmd.Source -Arguments @("-m","pip","install","--user","atopile")
            if ($res) {
                $found = Get-Command "ato.exe" -ErrorAction SilentlyContinue
                if (-not $found) { $found = Get-Command "atopile.exe" -ErrorAction SilentlyContinue }
                if ($found) { $atopileBin = $found.Source }
                $script:Installed.Add("atopile (pip --user)") | Out-Null
            }
        }
    } else {
        Write-Log -Level "INFO" -Message "uv/pipx/Python tidak tersedia; atopile opsional dilewati."
        $script:Skipped.Add("atopile (uv/Python tidak tersedia)") | Out-Null
    }

    # ----------------------------- STEP 7: .env & Ringkasan -------------------
    Write-Step "Konfigurasi .env & Verifikasi Akhir"

    if ($kicadInfo -and -not $CheckOnly) {
        Set-DotEnvVar -Key "KICAD_CLI_PATH" -Value $kicadInfo.Path
    } elseif ($kicadInfo -and $CheckOnly) {
        Write-Log -Level "INFO" -Message "[CheckOnly] Akan menulis KICAD_CLI_PATH=`"$($kicadInfo.Path)`" ke .env pada mode instalasi penuh."
    }

    if ($atopileBin -and -not $CheckOnly) {
        Set-DotEnvVar -Key "ATO_CLI_PATH" -Value $atopileBin
    } elseif ($atopileBin -and $CheckOnly) {
        Write-Log -Level "INFO" -Message "[CheckOnly] Akan menulis ATO_CLI_PATH=`"$atopileBin`" ke .env pada mode instalasi penuh."
    }

    # Verifikasi direktori library resmi KiCad (dibutuhkan untuk build ketat tanpa fallback palsu)
    $symDir = ""
    $fpDir  = ""
    if ($kicadInfo) {
        $kicadRoot = Split-Path -Parent (Split-Path -Parent $kicadInfo.Path)
        $candSym = @( $env:KICAD_SYMBOL_DIR, (Join-Path $kicadRoot "share\kicad\symbols") )
        $candFp  = @( $env:KICAD_FOOTPRINT_DIR, (Join-Path $kicadRoot "share\kicad\footprints") )
        foreach ($d in $candSym) { if ($d -and (Test-Path $d)) { $symDir = $d; break } }
        foreach ($d in $candFp)  { if ($d -and (Test-Path $d)) { $fpDir  = $d; break } }
    }
    if ($symDir -and $fpDir) {
        Write-Log -Level "OK" -Message "Library KiCad lengkap: symbols=$symDir, footprints=$fpDir"
    } else {
        Write-Log -Level "WARN" -Message "Direktori library KiCad belum terdeteksi (symbols=$(if ($symDir) { $symDir } else { 'TIDAK ADA' }), footprints=$(if ($fpDir) { $fpDir } else { 'TIDAK ADA' }))."
    }

    # Cek keberadaan GEMINI_API_KEY tanpa pernah mencetak nilainya ke log
    $envCheckPath = Join-Path $RepoRoot ".env"
    if (Test-Path $envCheckPath) {
        $gLine = Get-Content -Path $envCheckPath -ErrorAction SilentlyContinue | Where-Object { $_ -match "^GEMINI_API_KEY=" } | Select-Object -First 1
        $gVal = if ($gLine) { ($gLine -replace "^GEMINI_API_KEY=", "").Trim('"', "'", ' ') } else { "" }
        if ($gVal -and $gVal -ne "MY_GEMINI_API_KEY") {
            Write-Log -Level "OK" -Message "GEMINI_API_KEY terkonfigurasi di .env (nilai disembunyikan)."
        } else {
            Write-Log -Level "WARN" -Message "GEMINI_API_KEY belum diisi di .env — fitur AI Agent & PDF Datasheet memerlukan key ini saat dijalankan lokal."
        }
    } else {
        Write-Log -Level "WARN" -Message "File .env belum ada (salin .env.example ke .env lalu isi GEMINI_API_KEY untuk AI Agent)."
    }

    Write-Host ""
    Write-Log -Level "INFO" -Message "================ RINGKASAN VERIFIKASI ================"
    $nFinal = Get-Command "node" -ErrorAction SilentlyContinue
    $mFinal = Get-Command "npm"  -ErrorAction SilentlyContinue
    $pFinal = Get-Command "python" -ErrorAction SilentlyContinue
    Write-Log -Level "INFO" -Message "  node      : $(if ($nFinal) { (& $nFinal.Source -v).Trim() } else { 'TIDAK ADA' })"
    Write-Log -Level "INFO" -Message "  npm       : $(if ($mFinal) { (& $mFinal.Source -v).Trim() } else { 'TIDAK ADA' })"
    Write-Log -Level "INFO" -Message "  python    : $(if ($pFinal) { (& $pFinal.Source --version 2>&1 | Out-String).Trim() } else { 'TIDAK ADA' })"
    Write-Log -Level "INFO" -Message "  kicad-cli : $(if ($kicadInfo) { "v$($kicadInfo.Version) ($($kicadInfo.Path))" } else { "TIDAK ADA (target: KiCad $MinKiCadMajor+)" })"
    Write-Log -Level "INFO" -Message "  libraries : sym=$(if ($symDir) { $symDir } else { 'TIDAK ADA' }) | fp=$(if ($fpDir) { $fpDir } else { 'TIDAK ADA' })"
    Write-Log -Level "INFO" -Message "  atopile   : $(if ($atopileBin) { $atopileBin } else { 'tidak terpasang (opsional)' })"
    Write-Log -Level "INFO" -Message "  installed : $($script:Installed.Count) | skipped: $($script:Skipped.Count) | warnings: $($script:Warnings.Count) | errors: $($script:Errors.Count)"
    Write-Log -Level "INFO" -Message "  log file  : $LogFile"
    Write-Log -Level "INFO" -Message "======================================================"

    if ($script:Errors.Count -gt 0) {
        Write-Log -Level "WARN" -Message "Ditemukan $($script:Errors.Count) error. Langkah debugging cepat:"
        Write-Log -Level "WARN" -Message "  1. Buka file log: $LogFile"
        Write-Log -Level "WARN" -Message "  2. Cari baris '[ERROR]' atau 'exit=' untuk melihat perintah & stderr persis yang gagal."
        Write-Log -Level "WARN" -Message "  3. Jika winget gagal, coba jalankan PowerShell sebagai Administrator lalu ulangi."
        exit 1
    }

    Write-Log -Level "OK" -Message "Selesai! Jalankan aplikasi dengan: npm run dev"
    exit 0
} catch {
    $errLine = $_.InvocationInfo.ScriptLineNumber
    $errMsg  = $_.Exception.Message
    Write-Log -Level "ERROR" -Message "Exception tak terduga di baris ${errLine}: $errMsg"
    Add-Content -Path $LogFile -Value ($_.ScriptStackTrace) -Encoding utf8
    Write-Host "Detail stack trace tersimpan di: $LogFile" -ForegroundColor Yellow
    exit 1
}
