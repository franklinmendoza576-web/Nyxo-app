$ErrorActionPreference = "Stop"

$ProjectDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$PythonW = Join-Path $ProjectDir ".venv\Scripts\pythonw.exe"
if (-not (Test-Path $PythonW)) {
    $PythonW = Join-Path $ProjectDir ".venv\Scripts\python.exe"
}
$AppScript = Join-Path $ProjectDir "app.py"
$IconPath = Join-Path $ProjectDir "aura_player\assets\nyxo_logo.ico"

if (-not (Test-Path $PythonW)) {
    throw "No se encontro el entorno Python en $PythonW"
}
if (-not (Test-Path $AppScript)) {
    throw "No se encontro app.py en $AppScript"
}

$Shell = New-Object -ComObject WScript.Shell

$DesktopDir = [Environment]::GetFolderPath("Desktop")
$StartMenuPrograms = [Environment]::GetFolderPath("Programs")

# Limpiar accesos directos antiguos de Aura Music si existen
foreach ($OldShortcut in @(
    (Join-Path $DesktopDir "Aura Music.lnk"),
    (Join-Path $StartMenuPrograms "Aura Music.lnk")
)) {
    if (Test-Path $OldShortcut) {
        Remove-Item $OldShortcut -Force
    }
}

$Targets = @(
    (Join-Path $DesktopDir "Nyxo.lnk"),
    (Join-Path $StartMenuPrograms "Nyxo.lnk")
)

foreach ($ShortcutPath in $Targets) {
    $Parent = Split-Path -Parent $ShortcutPath
    if (-not (Test-Path $Parent)) {
        New-Item -ItemType Directory -Force -Path $Parent | Out-Null
    }
    $Shortcut = $Shell.CreateShortcut($ShortcutPath)
    $Shortcut.TargetPath = $PythonW
    $Shortcut.Arguments = "`"$AppScript`""
    $Shortcut.WorkingDirectory = $ProjectDir
    if (Test-Path $IconPath) {
        $Shortcut.IconLocation = "$IconPath,0"
    }
    $Shortcut.Description = "Nyxo - Reproductor de musica offline y explorador online"
    $Shortcut.Save()
    Write-Output "Acceso directo creado: $ShortcutPath"
}
