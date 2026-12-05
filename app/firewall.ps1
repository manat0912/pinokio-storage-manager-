param(
  [string]$AppName,
  [string]$AppRoot,
  [string]$LinkRoot,
  [string]$Manifest
)

$ErrorActionPreference = 'Stop'

# Rules created by this tool share one group so they can be inspected together.
$RuleGroup = 'Pinokio Apps'
# Interpreters that commonly open network ports for Pinokio apps.
$ExeNames = @('python.exe', 'pythonw.exe', 'node.exe')
# Folders that never hold an interpreter but make a scan slow.
$SkipFolders = @('.git', 'node_modules', 'site-packages', '__pycache__', 'Lib',
  'models', 'output', 'outputs', 'cache', '.cache', 'tmp', 'temp')

function Test-IsAdmin {
  $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function New-FirewallRule($rule, [string]$app) {
  New-NetFirewallRule -DisplayName $rule.display -Group $RuleGroup -Direction Inbound `
    -Action Allow -Program $rule.path -Profile Any `
    -Description ("Allowed by Storage Manager for " + $app) -ErrorAction Stop | Out-Null
}

# Elevated worker: apply a prepared rule list and report the outcome.
if ($Manifest) {
  $job = Get-Content -LiteralPath $Manifest -Raw | ConvertFrom-Json
  $applied = New-Object System.Collections.Generic.List[object]
  foreach ($rule in @($job.rules)) {
    if (-not $rule) { continue }
    try {
      if (-not (Test-Path -LiteralPath $rule.path -PathType Leaf)) {
        throw 'The executable no longer exists.'
      }
      New-FirewallRule $rule $job.app
      $applied.Add(@{ program = $rule.path; action = 'added'; display = $rule.display; error = $null })
    } catch {
      $applied.Add(@{ program = $rule.path; action = 'error'; display = $rule.display; error = $_.Exception.Message })
    }
  }
  @{ rules = $applied.ToArray() } | ConvertTo-Json -Depth 4 -Compress |
    Set-Content -LiteralPath ($Manifest + '.out.json') -Encoding UTF8
  exit 0
}

if (-not $AppName -or -not $AppRoot) { throw 'AppName and AppRoot are required.' }

# Depth-limited walk that never follows a link, junction, or mount point.
function Find-Interpreters([string]$root) {
  $found = New-Object System.Collections.Generic.List[string]
  $queue = New-Object System.Collections.Generic.Queue[object]
  $queue.Enqueue(@($root, 0))
  while ($queue.Count -gt 0) {
    $item = $queue.Dequeue()
    $dir = [string]$item[0]
    $depth = [int]$item[1]
    $entries = @()
    try { $entries = Get-ChildItem -LiteralPath $dir -Force -ErrorAction SilentlyContinue } catch { continue }
    foreach ($entry in @($entries)) {
      if ($entry.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { continue }
      if ($entry.PSIsContainer) {
        if ($depth -lt 9 -and ($SkipFolders -notcontains $entry.Name)) {
          $queue.Enqueue(@($entry.FullName, $depth + 1))
        }
      } elseif ($ExeNames -contains $entry.Name) {
        $found.Add($entry.FullName)
      }
    }
  }
  return $found
}

# A virtual environment's python.exe launches the interpreter named in pyvenv.cfg.
function Get-BaseInterpreters([string]$exe) {
  $binDirectory = Split-Path -Parent $exe
  $binName = Split-Path -Leaf $binDirectory
  if ($binName -ne 'Scripts' -and $binName -ne 'bin') { return @() }
  $config = Join-Path (Split-Path -Parent $binDirectory) 'pyvenv.cfg'
  if (-not (Test-Path -LiteralPath $config -PathType Leaf)) { return @() }
  $baseHome = $null
  foreach ($line in @(Get-Content -LiteralPath $config -ErrorAction SilentlyContinue)) {
    if ($line -match '^\s*home\s*=\s*(.+?)\s*$') { $baseHome = $matches[1].Trim('"', "'"); break }
  }
  if (-not $baseHome) { return @() }
  $result = @()
  foreach ($name in @('python.exe', 'pythonw.exe')) {
    $candidate = Join-Path $baseHome $name
    if (Test-Path -LiteralPath $candidate -PathType Leaf) { $result += $candidate }
  }
  return $result
}

$root = $AppRoot
$rootItem = Get-Item -LiteralPath $AppRoot -ErrorAction SilentlyContinue
if ($rootItem) { $root = $rootItem.FullName }
if ($root.Length -gt 1) { $root = $root.TrimEnd('\', '/') }

$link = $null
if ($LinkRoot) {
  $link = $LinkRoot
  $linkItem = Get-Item -LiteralPath $LinkRoot -ErrorAction SilentlyContinue
  if ($linkItem) { $link = $linkItem.FullName }
  if ($link.Length -gt 1) { $link = $link.TrimEnd('\', '/') }
}

# Windows Firewall keys an allow rule by executable path, so every path the app
# can be launched through needs its own rule: the new physical location, the
# original Pinokio link path, and the base interpreter a venv starts.
$seen = New-Object 'System.Collections.Generic.HashSet[string]'
$candidates = New-Object System.Collections.Generic.List[object]

function Add-RuleCandidate([string]$path, [string]$label) {
  if (-not $path) { return }
  if ($label.Length -gt 120) { $label = $label.Substring(0, 117) + '...' }
  $item = Get-Item -LiteralPath $path -ErrorAction SilentlyContinue
  if (-not $item -or $item.PSIsContainer) { return }
  if (-not $seen.Add($path.ToLowerInvariant())) { return }
  $candidates.Add(@{ display = "Pinokio $AppName - $label"; path = $path })
}

foreach ($exe in @(Find-Interpreters $root)) {
  $relative = $exe
  if ($exe.Length -gt $root.Length) { $relative = $exe.Substring($root.Length).TrimStart('\', '/') }
  Add-RuleCandidate $exe $relative
  if ($link -and $relative -ne $exe -and $relative) {
    Add-RuleCandidate (Join-Path $link $relative) ("linked " + $relative)
  }
  foreach ($base in @(Get-BaseInterpreters $exe)) {
    Add-RuleCandidate $base ("base " + $base)
  }
}

# Rules this tool already created, plus any rule that already targets the path.
$existing = New-Object 'System.Collections.Generic.HashSet[string]'
try {
  foreach ($rule in @(Get-NetFirewallRule -Group $RuleGroup -ErrorAction SilentlyContinue)) {
    if (-not $rule) { continue }
    foreach ($filter in @(Get-NetFirewallApplicationFilter -AssociatedNetFirewallRule $rule -ErrorAction SilentlyContinue)) {
      if ($filter -and $filter.Program) { [void]$existing.Add(([string]$filter.Program).ToLowerInvariant()) }
    }
  }
} catch {}

$rows = New-Object System.Collections.Generic.List[object]
$pending = New-Object System.Collections.Generic.List[object]
foreach ($candidate in $candidates) {
  $key = $candidate.path.ToLowerInvariant()
  $filter = $null
  if (-not $existing.Contains($key)) {
    try { $filter = Get-NetFirewallApplicationFilter -Program $candidate.path -ErrorAction SilentlyContinue } catch {}
  }
  if ($existing.Contains($key) -or $filter) {
    if (-not $existing.Contains($key)) { [void]$existing.Add($key) }
    $rows.Add(@{ program = $candidate.path; action = 'exists'; display = $candidate.display })
    continue
  }
  $pending.Add($candidate)
}

if ($pending.Count -gt 0) {
  $isAdmin = Test-IsAdmin
  if ($isAdmin) {
    foreach ($candidate in $pending) {
      try {
        New-FirewallRule $candidate $AppName
        $rows.Add(@{ program = $candidate.path; action = 'added'; display = $candidate.display })
      } catch {
        $rows.Add(@{ program = $candidate.path; action = 'error'; display = $candidate.display; error = $_.Exception.Message })
      }
    }
  } else {
    # One approval prompt for every path, instead of one per rule.
    $manifestPath = Join-Path ([System.IO.Path]::GetTempPath()) ('pinokio-firewall-' + [guid]::NewGuid().ToString('N') + '.json')
    $resultPath = $manifestPath + '.out.json'
    try {
      @{ app = $AppName; rules = @($pending | ForEach-Object { @{ display = $_.display; path = $_.path } }) } |
        ConvertTo-Json -Depth 5 -Compress | Set-Content -LiteralPath $manifestPath -Encoding UTF8
      $arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "{0}" -Manifest "{1}"' -f $PSCommandPath, $manifestPath
      Start-Process -FilePath 'powershell.exe' -ArgumentList $arguments -Verb RunAs -Wait -WindowStyle Hidden -ErrorAction Stop
      if (Test-Path -LiteralPath $resultPath -PathType Leaf) {
        $applied = @((Get-Content -LiteralPath $resultPath -Raw | ConvertFrom-Json).rules)
        foreach ($row in $applied) {
          if (-not $row) { continue }
          $rows.Add(@{ program = $row.program; action = $row.action; display = $row.display; error = $row.error })
        }
      } else {
        foreach ($candidate in $pending) {
          $rows.Add(@{ program = $candidate.path; action = 'error'; display = $candidate.display
            error = 'The administrator step did not report a result. Check Windows Firewall.' })
        }
      }
    } catch {
      $message = $_.Exception.Message
      if ($message -match 'canceled by the user|operation was canceled') {
        $message = 'The Windows administrator prompt was dismissed, so the firewall rules were not added.'
      }
      foreach ($candidate in $pending) {
        $rows.Add(@{ program = $candidate.path; action = 'error'; display = $candidate.display; error = $message })
      }
    } finally {
      Remove-Item -LiteralPath $manifestPath, $resultPath -Force -ErrorAction SilentlyContinue
    }
  }
}

@{ rules = $rows.ToArray() } | ConvertTo-Json -Depth 4 -Compress
