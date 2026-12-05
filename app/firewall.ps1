param(
  [Parameter(Mandatory=$true)][string]$AppName,
  [Parameter(Mandatory=$true)][string]$AppRoot
)

$ErrorActionPreference = 'Stop'

# Executables that commonly open network ports for Pinokio apps.
$names = @('python.exe', 'pythonw.exe', 'node.exe')

# Depth-limited native enumeration is fast and cannot loop through junctions.
$found = @()
Get-ChildItem -LiteralPath $AppRoot -Recurse -Depth 6 -File -ErrorAction SilentlyContinue |
  Where-Object {
    ($names -contains $_.Name) -and
    (($_.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -eq 0)
  } |
  ForEach-Object { $found += $_.FullName }

$out = New-Object System.Collections.Generic.List[object]
$seen = New-Object 'System.Collections.Generic.HashSet[string]'

foreach ($exe in $found) {
  $key = $exe.ToLowerInvariant()
  if (-not $seen.Add($key)) { continue }
  $base = [System.IO.Path]::GetFileName($exe)
  $displayName = "Pinokio $AppName $base"

  if (Get-NetFirewallRule -DisplayName $displayName -ErrorAction SilentlyContinue) {
    $out.Add(@{ program = $exe; action = 'exists' })
    continue
  }

  # A rule already targets this exact program path (case-insensitive match).
  if (Get-NetFirewallApplicationFilter -Program $exe -ErrorAction SilentlyContinue) {
    $out.Add(@{ program = $exe; action = 'exists' })
    continue
  }

  try {
    New-NetFirewallRule -DisplayName $displayName -Group 'Pinokio Apps' -Direction Inbound -Action Allow `
      -Program $exe -Profile Any -Description "Automatically allowed by Storage Manager for $AppName" `
      -ErrorAction Stop | Out-Null
    $out.Add(@{ program = $exe; action = 'added' })
  } catch {
    $out.Add(@{ program = $exe; action = 'error'; error = $_.Exception.Message })
  }
}

$out | ConvertTo-Json -Compress
