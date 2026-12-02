$ErrorActionPreference = "Stop"

$DesktopDir = [Environment]::GetFolderPath("Desktop")
$StartMenuPrograms = [Environment]::GetFolderPath("Programs")

foreach ($Path in @(
    (Join-Path $DesktopDir "Nyxo.lnk"),
    (Join-Path $StartMenuPrograms "Nyxo.lnk"),
    (Join-Path $DesktopDir "Aura Music.lnk"),
    (Join-Path $StartMenuPrograms "Aura Music.lnk")
)) {
    if (Test-Path $Path) {
        Remove-Item $Path -Force
        Write-Output "Eliminado: $Path"
    }
}
