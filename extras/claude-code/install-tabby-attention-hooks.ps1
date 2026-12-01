#Requires -Version 7.0
<#
.SYNOPSIS
Installs (or removes) Claude Code hooks that drive this Tabby fork's profile sidebar for
psmux profiles on Windows: the icon breathes while Claude works and bounces once it finishes
a reply or asks for permission. Windows counterpart of install-tabby-attention-hooks.sh.

.DESCRIPTION
  UserPromptSubmit,
  PreToolUse          -> set @tabby-working, unset @tabby-attention  (icon breathes; PreToolUse
                         also covers turns that start without a prompt, e.g. when a
                         background task reports back)
  Stop, Notification  -> unset @tabby-working, set @tabby-attention  (icon bounces)

The sidebar clears @tabby-attention itself once the session's tab is looked at, and
ignores @tabby-working once the session stops producing output (an interrupted reply).
The hooks do nothing when Claude is not running inside psmux.

The hooks run through Git Bash when it is installed (it starts faster, which matters for
PreToolUse) and through PowerShell otherwise. Edits $env:CLAUDE_CONFIG_DIR\settings.json
(default ~\.claude\settings.json) and keeps a timestamped backup next to it.

.EXAMPLE
pwsh -File install-tabby-attention-hooks.ps1
.EXAMPLE
pwsh -File install-tabby-attention-hooks.ps1 -Uninstall
#>
[CmdletBinding()]
param (
    [switch] $Uninstall,
    # Shell the hooks run in; Auto picks Git Bash when it is installed
    [ValidateSet('Auto', 'Bash', 'PowerShell')]
    [string] $Shell = 'Auto'
)

$ErrorActionPreference = 'Stop'
$marker = '@tabby-attention'

function Test-GitBash {
    if ($env:CLAUDE_CODE_GIT_BASH_PATH -and (Test-Path $env:CLAUDE_CODE_GIT_BASH_PATH)) {
        return $true
    }
    foreach ($root in $env:ProgramFiles, ${env:ProgramFiles(x86)}, "$env:LOCALAPPDATA\Programs") {
        if ($root -and (Test-Path (Join-Path $root 'Git\bin\bash.exe'))) {
            return $true
        }
    }
    return $false
}

if ($Shell -eq 'Auto') {
    $Shell = (Test-GitBash) ? 'Bash' : 'PowerShell'
}

if ($Shell -eq 'Bash') {
    $hookShell = 'bash'
    $start = '[ -n "$TMUX_PANE" ] && tmux set-option -t "$TMUX_PANE" @tabby-working 1 '';'' set-option -t "$TMUX_PANE" -u @tabby-attention >/dev/null 2>&1; exit 0'
    $done = '[ -n "$TMUX_PANE" ] && tmux set-option -t "$TMUX_PANE" -u @tabby-working '';'' set-option -t "$TMUX_PANE" @tabby-attention 1 >/dev/null 2>&1; exit 0'
} else {
    $hookShell = 'powershell'
    $start = 'if ($env:TMUX_PANE) { tmux set-option -t $env:TMUX_PANE ''@tabby-working'' 1 '';'' set-option -t $env:TMUX_PANE -u ''@tabby-attention'' *> $null }; exit 0'
    $done = 'if ($env:TMUX_PANE) { tmux set-option -t $env:TMUX_PANE -u ''@tabby-working'' '';'' set-option -t $env:TMUX_PANE ''@tabby-attention'' 1 *> $null }; exit 0'
}
$wanted = [ordered]@{ Stop = $done; Notification = $done; UserPromptSubmit = $start; PreToolUse = $start }

$configDir = $env:CLAUDE_CONFIG_DIR ? $env:CLAUDE_CONFIG_DIR : (Join-Path $HOME '.claude')
$path = Join-Path $configDir 'settings.json'
New-Item -ItemType Directory -Force $configDir | Out-Null

$settings = [ordered]@{}
if ((Test-Path $path) -and (Get-Item $path).Length -gt 0) {
    $backup = "$path.bak-$(Get-Date -Format yyyyMMddHHmmss)"
    Copy-Item $path $backup
    Write-Host "backup: $backup"
    $settings = Get-Content $path -Raw | ConvertFrom-Json -AsHashtable
}
if (-not $settings.Contains('hooks')) {
    $settings['hooks'] = [ordered]@{}
}
$hooks = $settings['hooks']

# drop any earlier copy of these hooks so re-running stays idempotent
foreach ($hookEvent in @($hooks.Keys)) {
    $groups = @(foreach ($group in $hooks[$hookEvent]) {
        $kept = @($group['hooks'] | Where-Object { $_ -and "$($_['command'])" -notlike "*$marker*" })
        if ($kept.Count) {
            $group['hooks'] = $kept
            $group
        }
    })
    if ($groups.Count) {
        $hooks[$hookEvent] = $groups
    } else {
        $hooks.Remove($hookEvent)
    }
}

if (-not $Uninstall) {
    foreach ($hookEvent in $wanted.Keys) {
        $group = [ordered]@{}
        if ($hookEvent -eq 'PreToolUse') {
            $group['matcher'] = '*'
        }
        $group['hooks'] = @([ordered]@{ type = 'command'; command = $wanted[$hookEvent]; shell = $hookShell })
        $hooks[$hookEvent] = @($hooks[$hookEvent]) + @($group) | Where-Object { $_ }
        $hooks[$hookEvent] = @($hooks[$hookEvent])
    }
}
if ($hooks.Count -eq 0) {
    $settings.Remove('hooks')
}

$tmp = "$path.tmp"
[IO.File]::WriteAllText($tmp, (($settings | ConvertTo-Json -Depth 100) + "`n"))
Move-Item $tmp $path -Force
Write-Host "$($Uninstall ? 'removed' : "installed ($hookShell)") Tabby attention hooks in $path"

if (-not $Uninstall -and -not (Get-Command tmux -ErrorAction Ignore)) {
    Write-Warning 'tmux (psmux) is not on PATH here; the hooks only act inside psmux sessions (winget install marlocarlo.psmux)'
}
Write-Host 'restart running Claude Code sessions (or run /hooks) to pick up the change'
