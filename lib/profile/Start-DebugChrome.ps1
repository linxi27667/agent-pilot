<#
.SYNOPSIS
    Launch or inspect a dedicated Debug Profile Chrome window for agent-pilot.

.DESCRIPTION
    Convenience wrapper around Start-DebugBrowser.ps1 defaulting to Google Chrome
    on loopback CDP port 9222 with an isolated profile under
    %LOCALAPPDATA%\AgentBrowserBridge\profiles\Chrome-<Scene>.
    Pass -ProfileRoot and a distinct -Port when isolating multiple accounts or runs.
#>
[CmdletBinding()]
param(
    [ValidatePattern('^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$')]
    [string]$Scene = 'default',
    [ValidateRange(0, 65535)]
    [int]$Port = 9222,
    [string]$ProfileRoot = '',
    [string]$ExecutablePath = '',
    [string]$Url = '',
    [switch]$CheckOnly,
    [switch]$Json,
    [switch]$AllowHiddenDesktop,
    [switch]$Background
)

$ErrorActionPreference = 'Stop'
$launcher = Join-Path $PSScriptRoot 'Start-DebugBrowser.ps1'
$launcherArgs = @{
    Browser = 'Chrome'
    Scene   = $Scene
    Port    = $Port
}
if ($ProfileRoot) { $launcherArgs.ProfileRoot = $ProfileRoot }
if ($ExecutablePath) { $launcherArgs.ExecutablePath = $ExecutablePath }
if ($Url) { $launcherArgs.Url = $Url }
if ($CheckOnly) { $launcherArgs.CheckOnly = $true }
if ($Json) { $launcherArgs.Json = $true }
if ($AllowHiddenDesktop) { $launcherArgs.AllowHiddenDesktop = $true }
if ($Background) { $launcherArgs.Background = $true }
& $launcher @launcherArgs
exit $LASTEXITCODE
