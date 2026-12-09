# The client test rig's launch: installs the game client, signs the real Steam client
# in from the saved CI login, launches the game with the loader and the plugin set
# (ci/client-rig-set.ps1 put them in the install), and records what happened under
# -OutDir for ci/verdict.ps1 -Client. It decides nothing: pass or fail is the verdict's.
#
#   -Phase Install  steamcmd installs the game client for -Branch (verified against the
#                   install's own manifest) and prints install_dir for the workflow.
#   -Phase Launch   firewall (outbound blocked for every exe in the install), modloader.ini,
#                   SHA-256 of every DLL, Steam client sign-in, the game launch (one relaunch
#                   rule, below), then the files the verdict reads.
#   -Check          exercises the helpers with no login, to catch a script bug before one.
#
# Written to -OutDir (set.json is the set script's):
#   boot.json         process facts for the shipping exe
#   dll-hashes.json   sha256 before the first launch and after the last stop
#   modloader.log, proxy.log, autoupdate.log   the loader's logs of the last attempt, scrubbed
#   declared-features-<CL>.v1.txt   the loader's dump of the plugins and features it ran (ModLoader\Logs\declared-features.v1.txt),
#                     copied when the loader wrote one, named for the game CL its game_cl line holds; boot.json's
#                     declared_features names it, or says null (a loader that does not write the dump yet). Not judged
#                     by the verdict: a missing dump is no failure. The catalog leg of sr-client-check.yml reads it.
#
#   attempt1\         only when attempt 1 was lost to that dialog or an early exit (below): the loader's logs of that
#                     attempt, the Steam client log lines of its time window, the tail of the
#                     game's own log, a listing of its log and crash folders, and dialog.txt (the
#                     text of the Steam and game windows). Evidence only: the verdict never reads it.
#
# Relaunch: the first launch in a client session can end on Steam's "Application load
# error" dialog, which holds the process open with no timeout, or the game process can be gone
# within -EarlyExitSec of its start (any exit code, no dialog, boot not finished). Those two, and
# only those, kill the game and launch it again, at most -MaxRelaunch times; every attempt is recorded in boot.json. Any other failure is
# left as it is for the verdict. Before the
# relaunch clears the loader's logs and the crash folders, attempt 1's are copied (see
# Save-AttemptEvidence); that is read-only on the dialog: windows are enumerated and their
# text read, nothing is clicked, sent a key or message, or closed. A capture that fails is
# one line in the job log and changes nothing else.
#
# -PayloadScript <ps1> (the data-extract workflow): launch a clean install with no loader and
# no plugin, and run that script as a background job once the game process exists, with the
# game's process id, its Win64 folder and -OutDir as arguments. The attempt ends when the
# script ends (settled if it completed, else 'payload failed: <reason>') or after
# -AttemptCapSec, which then bounds the whole payload. Everything else is as above. The script must
# be a .ps1 file inside the checked-out repository ($env:GITHUB_WORKSPACE): a URL, a path outside
# it or a link is refused before anything is installed or launched.
#
# The login arrives in STEAM_USER and STEAM_CACHE and is cleared from the environment
# before the game starts. Everything printed or written goes through Scrub. Steam's own
# config files and the game's files never reach -OutDir; the only parts of Steam's logs and
# the game's engine log that do are the scrubbed lines in attempt1\ above.
#
# The persona name is read from what the Steam client wrote after the sign-in, once the game
# is stopped and Steam has shut down. If that cannot be determined the scrub and the leak
# gate cannot cover it, so the launch writes rig-hold.txt (in RUNNER_TEMP) saying why, and
# the workflow uploads and publishes nothing taken from the logs.
[CmdletBinding()]
param(
    [ValidateSet('Install', 'Launch')][string]$Phase,
    [string]$Branch = 'public',
    [string]$InstallDir = '',
    [string]$OutDir = 'out',
    [string]$GameArgs = '-nullrhi -unattended -nosound -log',
    # Longest an attempt may take to boot; a finished boot always gets its settle.
    [int]$AttemptCapSec = 300,
    [int]$SettleSec = 60,
    [int]$MaxRelaunch = 2,
    # A game process that is gone this soon after its start, with no dialog, is a lost attempt like the load error.
    [int]$EarlyExitSec = 60,
    [string]$PayloadScript = '',
    [switch]$Check
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class RigWin {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr p, EnumProc f, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  static string Text(IntPtr h) { var s = new StringBuilder(1024); GetWindowTextW(h, s, 1024); return s.ToString(); }
  static string Cls(IntPtr h) { var s = new StringBuilder(256); GetClassNameW(h, s, 256); return s.ToString(); }
  public static string[] Snapshot() {
    var r = new List<string>();
    EnumWindows((h, l) => {
      uint pid; GetWindowThreadProcessId(h, out pid);
      var kids = new List<string>();
      EnumChildWindows(h, (c, m) => { var t = Text(c); if (t.Length > 0) kids.Add(Cls(c) + "=" + t.Replace("\r", " ").Replace("\n", " ")); return true; }, IntPtr.Zero);
      r.Add("pid=" + pid + " visible=" + IsWindowVisible(h) + " class=" + Cls(h) + " title=[" + Text(h) + "] children=[" + string.Join(" | ", kids) + "]");
      return true;
    }, IntPtr.Zero);
    return r.ToArray();
  }
}
'@

# ---- helpers (also run by -Check) -----------------------------------------------------

# The one payload script a run may execute: a .ps1 file that exists inside $Root (the checked-out
# repository, $env:GITHUB_WORKSPACE), given as a path relative to $Cwd or absolute. A URL, a UNC or
# device path, a path outside $Root (.. included), a link, or another file type is refused.
function Resolve-PayloadScript([string]$Path, [string]$Root, [string]$Cwd) {
    if (-not $Root) { throw '-PayloadScript is only accepted inside a workflow run (GITHUB_WORKSPACE is not set)' }
    if ($Path -match '^[A-Za-z][A-Za-z0-9+.-]+:' -or $Path -match '^(\\\\|//)' -or $Path -match '[*?<>|"]') {
        throw "-PayloadScript must be a path inside the repository, not a URL or a special path: $Path"
    }
    $base = [IO.Path]::GetFullPath($Root).TrimEnd('\', '/')
    $full = [IO.Path]::GetFullPath([IO.Path]::Combine($Cwd, $Path))
    if (-not $full.StartsWith($base + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
        throw "-PayloadScript must be inside the checked-out repository ($base): $Path"
    }
    if ([IO.Path]::GetExtension($full) -ne '.ps1') { throw "-PayloadScript must be a .ps1 file: $Path" }
    $item = Get-Item -LiteralPath $full -ErrorAction SilentlyContinue
    if (-not $item -or $item.PSIsContainer) { throw "-PayloadScript is not a file: $Path" }
    if ($item.LinkType) { throw "-PayloadScript must not be a link: $Path" }
    # No link on the way either: a junction or symlink in a parent directory could lead outside.
    $cur = $base
    foreach ($part in $full.Substring($base.Length + 1).Split([char[]]@('\', '/'))) {
        $cur = Join-Path $cur $part
        if ((Get-Item -LiteralPath $cur -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "-PayloadScript must not go through a link ($cur): $Path" }
    }
    $full
}

# The first dialog among the snapshot's windows that means a failed launch. 'load-error' is
# the known first-launch Steam error (any owner: Steam may raise it); 'dialog' is a visible
# window of the game with a crash or error title, e.g. the loader's "The game has crashed".
function Find-GameDialog([string[]]$Lines, [int[]]$GamePids) {
    $found = $null
    foreach ($l in $Lines) {
        if ($l -match '^pid=(\d+) visible=(\w+) class=(.*?) title=\[(.*?)\] children=\[(.*)\]$') {
            $owner = [int]$Matches[1]; $visible = $Matches[2]; $class = $Matches[3]; $title = $Matches[4]; $kids = $Matches[5]
            if ($visible -ne 'True') { continue }
            if ($class -eq '#32770' -and $title -ceq 'Steam Error' -and $kids -match 'Application load error') {
                return [pscustomobject]@{ Kind = 'load-error'; Title = $title; Text = $kids }
            }
            if (-not $found -and $owner -in $GamePids -and $title -match '(?i)crash|fatal|error|exception') {
                $found = [pscustomobject]@{ Kind = 'dialog'; Title = $title; Text = $kids }
            }
        }
    }
    return $found
}

# Created before the launch: the updater child runs before Core makes the ini. No BOM, which
# would hide the first section.
function New-IniText { "[AutoUpdate]`r`nEnabled=0`r`n[Logging]`r`nLevel=INFO`r`n[UI]`r`nEnabled=0`r`n" }

function Build-LoginUsers([string]$id64, [string]$name, [long]$now) {
    "`"users`"`n{`n`"$id64`"`n{`n`"AccountName`" `"$name`"`n`"PersonaName`" `"$name`"`n`"RememberPassword`" `"1`"`n`"WantsOfflineMode`" `"0`"`n`"SkipOfflineModeWarning`" `"0`"`n`"AllowAutoLogin`" `"1`"`n`"MostRecent`" `"1`"`n`"Timestamp`" `"$now`"`n}`n}`n"
}

# sha256 of dwmapi.dll and every DLL and EXE under ModLoader, keyed by path relative to the
# game's Win64 folder.
function Get-DllHashes([string]$Bin) {
    $files = @()
    $proxy = Join-Path $Bin 'dwmapi.dll'
    if (Test-Path -LiteralPath $proxy) { $files += Get-Item -LiteralPath $proxy }
    $ml = Join-Path $Bin 'ModLoader'
    if (Test-Path -LiteralPath $ml) { $files += @(Get-ChildItem -LiteralPath $ml -Recurse -File | Where-Object { $_.Extension -in '.dll', '.exe' }) }
    $h = [ordered]@{}
    foreach ($f in $files) {
        $h[($f.FullName.Substring($Bin.Length).TrimStart('\', '/') -replace '\\', '/')] = (Get-FileHash -Algorithm SHA256 -LiteralPath $f.FullName).Hash.ToLower()
    }
    return $h
}

# Every exe under the install: the game, the loader's updater, UE's crash reporter and
# anything else the game or a plugin could start from there.
function Get-InstallExes([string]$Dir) {
    @(Get-ChildItem -LiteralPath $Dir -Recurse -File -Force -Filter *.exe -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName } | Sort-Object)
}

# The persona names Steam wrote after the sign-in. loginusers.vdf is first written by the rig
# with the account name as the persona; it counts only when Steam rewrote it. localconfig.vdf
# (userdata\<id>\config) is Steam's own. Known is false when neither gives a name Steam wrote,
# or when a name is under 3 characters, which the scrub cannot match safely.
function Get-Personas([string]$LoginUsers, [string]$Written, [string]$LocalConfig, [string]$Id64) {
    $names = [Collections.Generic.List[string]]::new()
    $short = $false; $known = $false
    $norm = { param($t) ("$t" -replace '\s+', ' ').Trim() }
    $rewritten = ($LoginUsers -ne '') -and ((& $norm $LoginUsers) -cne (& $norm $Written))
    $own = if ($LoginUsers -match ('"' + [regex]::Escape($Id64) + '"\s*\{([^{}]*)\}')) { $Matches[1] } else { '' }
    $fromLogin = $own -match '"PersonaName"\s+"([^"\r\n]*)"'
    if ($fromLogin) { $v = $Matches[1]; if ($v.Length -ge 3) { $names.Add($v) } elseif ($v) { $short = $true }; if ($rewritten) { $known = $true } }
    $fromConfig = $false
    foreach ($m in [regex]::Matches($LocalConfig, '"PersonaName"\s+"([^"\r\n]*)"')) {
        $fromConfig = $true; $known = $true
        $v = $m.Groups[1].Value
        if ($v.Length -ge 3) { $names.Add($v) } elseif ($v) { $short = $true }
    }
    if ($short -or $names.Count -eq 0) { $known = $false }
    $why = "loginusers.vdf rewritten by Steam: $(if ($rewritten) { 'yes' } else { 'no' }), persona in it: $(if ($fromLogin) { 'yes' } else { 'no' }); localconfig.vdf persona: $(if ($fromConfig) { 'yes' } else { 'no' })$(if ($short) { '; a name under 3 characters cannot be checked' })"
    return [pscustomobject]@{ Names = @($names | Select-Object -Unique); Known = $known; Why = $why }
}

# The last $Max lines of a text.
function Get-Tail([string]$Text, [int]$Max) {
    @(($Text -split "`r?`n") | Select-Object -Last $Max)
}

# The lines of a Steam client log written at or after $Since (local time: the logs stamp a
# line "[yyyy-MM-dd HH:mm:ss]"), the last $Max of them. A line with no stamp goes with the
# stamped line above it.
function Get-LogWindow([string]$Text, [datetime]$Since, [int]$Max = 400) {
    $keep = [Collections.Generic.List[string]]::new()
    $in = $false
    foreach ($l in ($Text -split "`r?`n")) {
        if ($l -match '^\[(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)\]') {
            $in = [datetime]::ParseExact($Matches[1], 'yyyy-MM-dd HH:mm:ss', [Globalization.CultureInfo]::InvariantCulture) -ge $Since
        }
        if ($in) { $keep.Add($l) }
    }
    @($keep | Select-Object -Last $Max)
}

function Read-Shared([string]$path) {
    $fs = [IO.File]::Open($path, 'Open', 'Read', 'ReadWrite,Delete')
    try { (New-Object IO.StreamReader($fs)).ReadToEnd() } finally { $fs.Dispose() }
}

# Whether an attempt is lost and the game should be launched again: it ended on Steam's load
# error, or the process exited within $EarlySec s of its start with no dialog and before the boot
# finished (a later crash is left for the verdict, which reads the last attempt only).
function Test-AttemptLost($Attempt, [int]$EarlySec) {
    [bool]($Attempt.load_error -or ($Attempt.exited_early -and $Attempt.seconds -lt $EarlySec -and -not $Attempt.dialog -and $null -eq $Attempt.boot_finished_s))
}

# The upload name of a declared-features dump: declared-features-<CL>.v1.txt, from its game_cl line, or $null
# when the text has no valid game_cl (a CL has no leading zero and at most 10 digits).
function Get-DeclaredFeaturesName([string]$Text) {
    if ($Text -cmatch '(?m)^game_cl\t([1-9][0-9]{0,9})\r?$') { "declared-features-$($Matches[1]).v1.txt" } else { $null }
}

if ($Check) {
    "Windows visible to this session: $(@([RigWin]::Snapshot()).Count)"
    $steamErr = 'pid=10 visible=True class=#32770 title=[Steam Error] children=[Static=Application load error 6:0000065432 | Button=OK]'
    $crash = 'pid=20 visible=True class=#32770 title=[The game has crashed] children=[Static=Report]'
    $splash = 'pid=20 visible=True class=SplashWnd title=[StarRupture Mod Loader] children=[]'
    $other = 'pid=30 visible=True class=#32770 title=[System Properties] children=[]'
    $hidden = 'pid=20 visible=False class=#32770 title=[The game has crashed] children=[]'
    if ((Find-GameDialog @($splash, $other, $hidden) @(20)) -ne $null) { throw 'a harmless window was taken for a dialog' }
    if ((Find-GameDialog @($steamErr) @(20)).Kind -ne 'load-error') { throw 'the Steam load error was not found' }
    if ((Find-GameDialog @($splash, $crash) @(20)).Kind -ne 'dialog') { throw 'the crash dialog was not found' }
    if (-not (Test-AttemptLost ([pscustomobject]@{ load_error = $false; exited_early = $true; seconds = 2; dialog = $null; boot_finished_s = $null }) 60)) { throw 'a 2 s exit was not a lost attempt' }
    if (-not (Test-AttemptLost ([pscustomobject]@{ load_error = $true; exited_early = $false; seconds = 200 }) 60)) { throw 'the load error was not a lost attempt' }
    if (Test-AttemptLost ([pscustomobject]@{ load_error = $false; exited_early = $true; seconds = 90; dialog = $null; boot_finished_s = $null }) 60) { throw 'a late exit was taken for a lost attempt' }
    if (Test-AttemptLost ([pscustomobject]@{ load_error = $false; exited_early = $false; seconds = 20 }) 60) { throw 'a running game was taken for a lost attempt' }
    if (Test-AttemptLost ([pscustomobject]@{ load_error = $false; exited_early = $true; seconds = 5; dialog = 'The game has crashed'; boot_finished_s = $null }) 60) { throw 'an exit after a dialog was taken for a lost attempt' }
    if (Test-AttemptLost ([pscustomobject]@{ load_error = $false; exited_early = $true; seconds = 50; dialog = $null; boot_finished_s = 48 }) 60) { throw 'a crash after the boot was taken for a lost attempt' }
    if ((Find-GameDialog @($crash) @(99)) -ne $null) { throw 'a dialog of another process counted' }
    if ((Find-GameDialog @('pid=10 visible=True class=#32770 title=[Steam Error] children=[Static=Something else]') @(20)) -ne $null) { throw 'another Steam error was taken for the load error' }
    $ini = New-IniText
    foreach ($want in '[AutoUpdate]', 'Enabled=0', 'Level=INFO', '[UI]') { if ($ini -notmatch [regex]::Escape($want)) { throw "the ini lacks $want" } }
    if ((Build-LoginUsers '1' 'a' 2) -notmatch '"AllowAutoLogin" "1"') { throw 'loginusers is wrong' }
    $tmp = Join-Path ([IO.Path]::GetTempPath()) ("rig-check-" + [guid]::NewGuid())
    New-Item -ItemType Directory -Force (Join-Path $tmp 'ModLoader\Plugins') | Out-Null
    'a' | Set-Content (Join-Path $tmp 'dwmapi.dll'); 'b' | Set-Content (Join-Path $tmp 'ModLoader\Plugins\X.dll'); 'c' | Set-Content (Join-Path $tmp 'ModLoader\readme.txt')
    $hs = Get-DllHashes $tmp
    Remove-Item -LiteralPath $tmp -Recurse -Force
    if (@($hs.Keys).Count -ne 2 -or -not $hs.Contains('ModLoader/Plugins/X.dll') -or $hs['dwmapi.dll'].Length -ne 64) { throw 'the DLL hashes are wrong' }

    # The exes to firewall come from the install, nested ones and the crash reporter included.
    $inst = Join-Path ([IO.Path]::GetTempPath()) ("rig-check-" + [guid]::NewGuid())
    foreach ($e in 'Game\Binaries\Win64\Game-Shipping.exe', 'Game\Binaries\Win64\ModLoader\Updater.exe', 'Engine\Binaries\Win64\CrashReportClient.exe', 'Engine\Extras\Redist\en-us\Prereq.exe') {
        New-Item -ItemType Directory -Force (Split-Path (Join-Path $inst $e)) | Out-Null
        'MZ' | Set-Content (Join-Path $inst $e)
    }
    'x' | Set-Content (Join-Path $inst 'Engine\Binaries\Win64\notes.txt'); 'MZ' | Set-Content (Join-Path $inst 'Engine\Binaries\Win64\Loader.dll')
    $exes = Get-InstallExes $inst
    Remove-Item -LiteralPath $inst -Recurse -Force
    if ($exes.Count -ne 4 -or @($exes | Where-Object { $_ -like '*\CrashReportClient.exe' }).Count -ne 1 -or @($exes | Where-Object { $_ -notlike '*.exe' }).Count) { throw 'the install exes are wrong' }

    # The persona comes only from what Steam wrote.
    $id = '76561198000000001'
    $mine = Build-LoginUsers $id 'acct1' 1
    $steam = "`"users`"`n{`n`"$id`"`n{`n`"AccountName`" `"acct1`"`n`"PersonaName`" `"Real Name`"`n`"Timestamp`" `"9`"`n}`n}`n"
    $cfg = "`"UserLocalConfigStore`"`n{`n`"friends`"`n{`n`"PersonaName`" `"Cfg Name`"`n}`n}`n"
    $p = Get-Personas $mine $mine '' $id
    if ($p.Known -or $p.Names -notcontains 'acct1') { throw 'an unrewritten loginusers.vdf was taken as the persona' }
    $p = Get-Personas $steam $mine '' $id
    if (-not $p.Known -or $p.Names -notcontains 'Real Name') { throw 'a persona Steam wrote to loginusers.vdf was not found' }
    $p = Get-Personas $mine $mine $cfg $id
    if (-not $p.Known -or $p.Names -notcontains 'Cfg Name') { throw 'the persona in localconfig.vdf was not found' }
    $p = Get-Personas ($steam -replace 'Real Name', 'Al') $mine '' $id
    if ($p.Known) { throw 'a persona under 3 characters was taken as checkable' }
    $p = Get-Personas '' $mine '' $id
    if ($p.Known -or $p.Names.Count) { throw 'a missing loginusers.vdf was taken as a persona' }
    # -PayloadScript: a .ps1 file inside the repository and nothing else.
    $ws = Join-Path ([IO.Path]::GetTempPath()) ("rig-check-" + [guid]::NewGuid())
    $wsLeaf = Split-Path $ws -Leaf
    New-Item -ItemType Directory -Force (Join-Path $ws 'ci') | Out-Null
    New-Item -ItemType Directory -Force "$ws-other" | Out-Null
    'x' | Set-Content (Join-Path $ws 'ci\p.ps1'); 'x' | Set-Content (Join-Path $ws 'ci\p.txt'); 'x' | Set-Content "$ws-other\p.ps1"
    try {
        if ((Resolve-PayloadScript './ci/p.ps1' $ws $ws) -ne (Join-Path $ws 'ci\p.ps1')) { throw 'a script inside the repository was refused' }
        if ((Resolve-PayloadScript (Join-Path $ws 'ci\p.ps1') $ws $ws) -ne (Join-Path $ws 'ci\p.ps1')) { throw 'an absolute path inside the repository was refused' }
        foreach ($bad in 'https://example.com/p.ps1', 'http://example.com/p.ps1', 'file:///C:/p.ps1', '\\host\share\p.ps1', '//host/share/p.ps1', "../$wsLeaf-other/p.ps1", "$ws-other\p.ps1", 'ci/../../p.ps1', 'ci/p.txt', 'ci/missing.ps1', 'ci', 'C:\Windows\System32\x.ps1') {
            $refused = $false
            try { [void](Resolve-PayloadScript $bad $ws $ws) } catch { $refused = $true }
            if (-not $refused) { throw "the payload path '$bad' was accepted" }
        }
        # A junction in a parent directory that leads outside the repository.
        New-Item -ItemType Junction -Path (Join-Path $ws 'ci\jl') -Target "$ws-other" | Out-Null
        $refused = $false
        try { [void](Resolve-PayloadScript './ci/jl/p.ps1' $ws $ws) } catch { $refused = $true }
        if (-not $refused) { throw 'a path through a junction was accepted' }
        $refused = $false
        try { [void](Resolve-PayloadScript './ci/p.ps1' '' $ws) } catch { $refused = $true }
        if (-not $refused) { throw 'a payload path was accepted with no workspace' }
    } finally { Remove-Item -LiteralPath $ws, "$ws-other" -Recurse -Force -ErrorAction SilentlyContinue }
    # The Steam log lines of an attempt's time window, and the tail of a log.
    $steamLog = "[2026-11-20 12:00:00] before`n[2026-11-20 12:00:20] launch`r`ncontinued`n[2026-11-20 12:00:30] Application load error`n"
    $win = Get-LogWindow $steamLog ([datetime]'2026-11-20 12:00:10')
    if ($win.Count -ne 4 -or $win[0] -notmatch 'launch' -or $win[1] -ne 'continued' -or ($win -join '|') -match 'before') { throw 'the log window is wrong' }
    if ((Get-LogWindow $steamLog ([datetime]'2026-11-20 13:00:00')) -match '\S') { throw 'a log window after the last line is not empty' }
    if ((Get-LogWindow $steamLog ([datetime]'2026-11-20 11:00:00') 2).Count -ne 2) { throw 'the log window is not capped' }
    if (((Get-Tail "a`nb`nc`nd" 2) -join ',') -ne 'c,d') { throw 'the tail is wrong' }
    if ((Get-DeclaredFeaturesName "format`t1`nkind`tdeclared-features`ngame_cl`t129402`nloader`t1.26.1`n") -ne 'declared-features-129402.v1.txt') { throw 'the dump name is wrong' }
    foreach ($bad in '', "format`t1`n", "game_cl`t0129402`n", "game_cl`t12345678901`n", "game_cl`t12 3`n", "game_cl`t../1`n", "xgame_cl`t1`n") {
        if ($null -ne (Get-DeclaredFeaturesName $bad)) { throw "a dump with no valid game_cl was named: $bad" }
    }
    'Check passed.'
    exit 0
}

if (-not $Phase) { throw '-Phase Install or Launch is required' }

# The job's outputs name this when the rig stops before the verdict.
function Set-Reason([string]$msg) {
    $f = Join-Path $env:RUNNER_TEMP 'rig-reason.txt'
    if (-not (Test-Path -LiteralPath $f)) { Set-Content -LiteralPath $f -Value (($msg -replace '\s+', ' ').Trim()) -Encoding utf8 }
}
function Stop-WithReason([string]$msg) { Set-Reason $msg; throw $msg }
# A Steam sign-in that failed (rejected, rate-limited, Guard asked, never signed in) is a
# different failure from a game that did not run: the marker lets a caller tell them apart.
function Stop-WithLogin([string]$msg) {
    Set-Content -LiteralPath (Join-Path $env:RUNNER_TEMP 'rig-login-failed.txt') -Value 'login' -Encoding ascii
    Stop-WithReason $msg
}

# ---- the login: read once, cleared from the environment ------------------------------
$user = "$env:STEAM_USER".Trim()
$cacheB64 = "$env:STEAM_CACHE".Trim()
Remove-Item Env:STEAM_USER, Env:STEAM_CACHE -ErrorAction SilentlyContinue
if ($user -notmatch '^[A-Za-z0-9_]{3,64}$') { Stop-WithReason 'STEAM_CI_USERNAME is not a valid Steam account name' }
Write-Host "::add-mask::$user"
try { $cacheBytes = [Convert]::FromBase64String($cacheB64) } catch { Stop-WithReason 'STEAM_CI_LOGIN_CACHE is not base64' }
$cacheB64 = $null
$cacheText = [Text.Encoding]::UTF8.GetString($cacheBytes)
if ($cacheText -notmatch '"ConnectCache"') { Stop-WithReason 'STEAM_CI_LOGIN_CACHE is not a steamcmd config.vdf with a ConnectCache entry' }
$script:secrets = [Collections.Generic.List[string]]::new()
$gateFile = Join-Path $env:RUNNER_TEMP 'rig-gate-terms.txt'

# Every value the leak gate and the scrub must know, masked in the job log as well.
function Add-Secret([string]$value, [switch]$Gate) {
    if (-not $value -or $script:secrets.Contains($value)) { return }
    Write-Host "::add-mask::$value"
    $script:secrets.Add($value)
    $script:secretRx = '(?i)' + (($script:secrets | Sort-Object Length -Descending | ForEach-Object { [regex]::Escape($_) }) -join '|')
    if ($Gate) { Add-Content -LiteralPath $gateFile -Value $value }
}
Add-Secret $user
foreach ($m in [regex]::Matches($cacheText, '"[^"\r\n]*"[ \t]+"([^"\r\n]{16,})"')) { Add-Secret $m.Groups[1].Value }

function Scrub([string]$s) {
    $s -replace '\[U:1:\d+\]', '[U:1:***]' -replace '7656119\d{10}', '***' -replace $script:secretRx, '***'
}
function Say([string]$s) { Write-Host (Scrub ("[{0:HH:mm:ss}] {1}" -f (Get-Date), $s)) }

# The logs cannot be made safe to publish: the workflow reads this file and withholds them.
function Set-Hold([string]$msg) {
    Set-Content -LiteralPath (Join-Path $env:RUNNER_TEMP 'rig-hold.txt') -Value (($msg -replace '\s+', ' ').Trim()) -Encoding utf8
}

$appId = '1631270'
$root = 'C:\steamcmd'
$steamcmd = Join-Path $root 'steamcmd.exe'
$steamDir = Join-Path ${env:ProgramFiles(x86)} 'Steam'
$steamExe = Join-Path $steamDir 'steam.exe'
$steamLogs = Join-Path $steamDir 'logs'
$steamFlags = '-silent -cef-disable-gpu -cef-disable-gpu-compositing -no-cef-sandbox -nofriendsui -nochatui'
$activeKey = 'HKCU:\Software\Valve\Steam\ActiveProcess'
$gameRx = '^(StarRupture|UnrealCEF|CrashReport|steamerrorreporter|WerFault)'

function Assert-ValveSigned([string]$file) {
    $sig = Get-AuthenticodeSignature $file
    if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -cnotmatch '^CN=Valve(?: Corp\.)?, (?:OU=[^,"]+, )?O=Valve(?: Corp\.)?, (?:L=Bellevue, )?S=Washington, C=US$') {
        throw "$(Split-Path $file -Leaf) is not Valve-signed (status $($sig.Status))"
    }
}

# ---- Phase Install: steamcmd -------------------------------------------------------------
function Install-Client {
    if ($Branch -notmatch '^[A-Za-z0-9_.]+$') { throw "bad branch name '$Branch'" }
    New-Item -ItemType Directory -Force $root | Out-Null
    $zip = Join-Path $env:RUNNER_TEMP 'steamcmd.zip'
    Invoke-WebRequest -Uri 'https://steamcdn-a.akamaihd.net/client/installer/steamcmd.zip' -OutFile $zip -TimeoutSec 120
    Expand-Archive -Path $zip -DestinationPath $root -Force
    Assert-ValveSigned $steamcmd
    Write-Host '::group::steamcmd self-update'
    & $steamcmd +quit | ForEach-Object { Write-Host (Scrub "$_") }
    Write-Host "self-update exit code: $LASTEXITCODE"
    Write-Host '::endgroup::'
    Assert-ValveSigned $steamcmd

    $cfgDir = Join-Path $root 'config'
    New-Item -ItemType Directory -Force $cfgDir | Out-Null
    [IO.File]::WriteAllBytes((Join-Path $cfgDir 'config.vdf'), $cacheBytes)

    $vol = Get-PSDrive -PSProvider FileSystem | Where-Object { $_.Free } | Sort-Object Free -Descending | Select-Object -First 1
    $install = Join-Path $vol.Root 'sr-client'
    New-Item -ItemType Directory -Force $install | Out-Null
    Write-Host ("Installing to {0} ({1:N1} GB free)" -f $install, ($vol.Free / 1GB))

    # The branch is always named, public included: steamcmd otherwise installs the branch it
    # last used for the app.
    $cmd = @('+@ShutdownOnFailedCommand', '1', '+@NoPromptForPassword', '1',
             '+force_install_dir', $install, '+login', $user, '+app_update', $appId, '-beta', $Branch, '+quit')
    $manifest = Join-Path $install "steamapps\appmanifest_$appId.acf"
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $installed = $false; $loginOk = $false; $all = ''
    for ($i = 1; $i -le 3 -and -not $installed; $i++) {
        Write-Host "::group::steamcmd attempt $i of 3"
        $lines = [Collections.Generic.List[string]]::new()
        $lastBucket = -1
        & $steamcmd @cmd 2>&1 | ForEach-Object {
            $line = Scrub "$_"
            $lines.Add($line)
            if ($line -match 'progress:\s+([\d.]+)') {
                $bucket = [int]([double]$Matches[1] / 10)
                if ($bucket -ne $lastBucket) { $lastBucket = $bucket; Write-Host ("[{0:N0}s] {1}" -f $sw.Elapsed.TotalSeconds, $line) }
            } else { Write-Host $line }
        }
        $code = $LASTEXITCODE
        Write-Host "steamcmd exit code: $code after $([int]$sw.Elapsed.TotalSeconds) s"
        Write-Host '::endgroup::'
        $all = $lines -join "`n"
        if ($all -match 'to Steam Public\.\.\.OK|Waiting for user info\.\.\.OK') { $loginOk = $true }
        $installed = ($code -eq 0) -and (Test-Path $manifest) -and ((Get-Content $manifest -Raw) -match '"StateFlags"\s+"4"')
        # A login failure is never retried: repeats get the account rate-limited.
        if (-not $loginOk) { break }
    }
    if (-not $installed) {
        if (-not $loginOk) {
            if ($all -match 'Rate Limit') { Stop-WithLogin 'Steam rate-limited the CI login; run the rig again later' }
            Stop-WithLogin 'Steam rejected the saved CI login: run steam-ci-login.ps1 -Renew'
        }
        if ($all -match 'No subscription|missing license|No license') { throw "The CI Steam account does not own StarRupture (app $appId)" }
        throw 'The game client did not install'
    }
    $acf = Get-Content $manifest -Raw
    $build = if ($acf -match '"buildid"\s+"(\d+)"') { $Matches[1] } else { '' }
    $mounted = if ($acf -match '"MountedConfig"\s*\{([^{}]*)\}') { $Matches[1] } else { '' }
    $beta = if ($mounted -match '"BetaKey"\s+"([^"]*)"') { $Matches[1] } else { '' }
    if ($beta -ne $Branch -or -not $build) { throw "Steam installed the wrong thing for branch ${Branch}: branch '$beta', build '$build'" }
    Write-Host "Installed build $build of branch $beta in $([int]$sw.Elapsed.TotalSeconds) s"
    "install_dir=$install" >> $env:GITHUB_OUTPUT
}

# ---- Phase Launch: the Steam client --------------------------------------------------------
function Test-ActiveUser {
    try { [long](Get-ItemPropertyValue $activeKey -Name ActiveUser -ErrorAction Stop) -ne 0 } catch { $false }
}
function Get-SteamProcs { @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match '^(steam|gameoverlayui)' }) }
function Start-Steam { Start-Process -FilePath $steamExe -ArgumentList $steamFlags -WorkingDirectory $steamDir | Out-Null }

function Stop-Steam {
    if (-not @(Get-SteamProcs).Count) { return }
    if (Test-Path -LiteralPath $steamExe) { Start-Process -FilePath $steamExe -ArgumentList '-shutdown' -WorkingDirectory $steamDir | Out-Null }
    $sw = [Diagnostics.Stopwatch]::StartNew()
    while ($sw.Elapsed.TotalSeconds -lt 45 -and @(Get-SteamProcs | Where-Object { $_.ProcessName -ne 'steamservice' }).Count) { Start-Sleep -Seconds 2 }
    @(Get-SteamProcs) | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 3
}

function Install-SteamClient {
    $setup = Join-Path $env:RUNNER_TEMP 'SteamSetup.exe'
    Invoke-WebRequest -Uri 'https://cdn.cloudflare.steamstatic.com/client/installer/SteamSetup.exe' -OutFile $setup -TimeoutSec 180
    Assert-ValveSigned $setup
    $p = Start-Process -FilePath $setup -ArgumentList '/S' -WindowStyle Hidden -PassThru
    if (-not $p.WaitForExit(300000)) { $p.Kill(); throw 'SteamSetup.exe did not finish in 5 min' }
    Assert-ValveSigned $steamExe
    Say "Steam client installed (setup exit code $($p.ExitCode))"
}

# First start: the client downloads itself. No login exists yet.
function Invoke-Bootstrap {
    Start-Steam
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $readyAt = $null
    while ($sw.Elapsed.TotalSeconds -lt 480) {
        Start-Sleep -Seconds 3
        $ready = (Test-Path -LiteralPath (Join-Path $steamDir 'steamui.dll')) -and @(Get-Process steamwebhelper -ErrorAction SilentlyContinue).Count -gt 0
        if ($ready -and -not $readyAt) { $readyAt = $sw.Elapsed.TotalSeconds }
        if (-not $ready) { $readyAt = $null }
        if ($readyAt -and ($sw.Elapsed.TotalSeconds - $readyAt) -ge 30) { break }
    }
    Assert-ValveSigned $steamExe
    if (-not $readyAt) { throw 'The Steam client did not come up (no steady steamwebhelper in 8 min)' }
    Say "Steam client up after $([int]$sw.Elapsed.TotalSeconds) s"
}

# The secret's config.vdf plus the ordinary "remember me" settings: the client signs in
# with no password and no Guard code.
function Write-ClientLogin {
    $cfgDir = Join-Path $steamDir 'config'
    New-Item -ItemType Directory -Force $cfgDir | Out-Null
    [IO.File]::WriteAllBytes((Join-Path $cfgDir 'config.vdf'), $cacheBytes)
    if (-not (Test-Path 'HKCU:\Software\Valve\Steam')) { New-Item -Path 'HKCU:\Software\Valve\Steam' -Force | Out-Null }
    Set-ItemProperty 'HKCU:\Software\Valve\Steam' -Name AutoLoginUser -Value $user -Type String
    Set-ItemProperty 'HKCU:\Software\Valve\Steam' -Name RememberPassword -Value 1 -Type DWord
    $script:loginUsersWritten = Build-LoginUsers $script:id64 $user ([DateTimeOffset]::UtcNow.ToUnixTimeSeconds())
    Set-Content -LiteralPath (Join-Path $cfgDir 'loginusers.vdf') -Value $script:loginUsersWritten -Encoding ascii -NoNewline
}

function Read-ConnectionLines {
    $p = Join-Path $steamLogs 'connection_log.txt'
    if (Test-Path -LiteralPath $p) { @((Read-Shared $p) -split "`r?`n") } else { @() }
}

# live | guard | denied | prompt | nothing, from what the client itself shows.
function Wait-ClientLogin([int]$cap = 180) {
    $before = @(Read-ConnectionLines).Count
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $promptAt = $null
    $result = 'nothing'
    while ($sw.Elapsed.TotalSeconds -lt $cap) {
        Start-Sleep -Seconds 3
        if (Test-ActiveUser) { $result = 'live'; break }
        $new = @(Read-ConnectionLines | Select-Object -Skip $before) -join "`n"
        if ($new -match '(?i)AccessDenied|InvalidPassword|Expired|Revoked|RateLimit|AccountLoginDenied') { $result = 'denied'; break }
        $titles = @([RigWin]::Snapshot())
        if (@($titles -match '(?i)title=\[[^\]]*(steam guard|two-factor|authenticator)').Count) { $result = 'guard'; break }
        if (@($titles -match '(?i)visible=True[^\[]*title=\[[^\]]*(sign in|log ?in)').Count) {
            if (-not $promptAt) { $promptAt = $sw.Elapsed.TotalSeconds }
            if (($sw.Elapsed.TotalSeconds - $promptAt) -ge 45) { $result = 'prompt'; break }
        } else { $promptAt = $null }
    }
    Say "Steam client login: $result after $([int]$sw.Elapsed.TotalSeconds) s"
    return $result
}

# The persona names are known only after the client ran, and Steam writes them out as it
# shuts down; the gate and the scrub need them. Returns the Get-Personas result.
function Read-Personas {
    $read = { param($p) if (Test-Path -LiteralPath $p) { Read-Shared $p } else { '' } }
    $login = & $read (Join-Path $steamDir 'config\loginusers.vdf')
    $local = & $read (Join-Path $steamDir "userdata\$script:id32\config\localconfig.vdf")
    return (Get-Personas $login $script:loginUsersWritten $local $script:id64)
}

# ---- Phase Launch: the game -----------------------------------------------------------------
function Enable-Firewall([string[]]$Programs) {
    Set-NetFirewallProfile -Profile Domain, Private, Public -Enabled True
    $off = @(Get-NetFirewallProfile | Where-Object { -not $_.Enabled })
    if ($off.Count) { throw 'The Windows firewall could not be switched on' }
    # Nothing in the install gets a way out: the game and the plugins in it, the loader's
    # updater and UE's crash reporter. The rule is per program, not a sandbox: a plugin can
    # still start a program from elsewhere on the runner.
    $n = 0
    foreach ($prog in $Programs) {
        $n++
        $name = 'sr-client-rig-block-{0:D3}-{1}' -f $n, (Split-Path $prog -Leaf)
        New-NetFirewallRule -DisplayName $name -Direction Outbound -Action Block -Program $prog -Profile Any -Enabled True | Out-Null
        $rule = Get-NetFirewallRule -DisplayName $name
        $filter = $rule | Get-NetFirewallApplicationFilter
        if ($rule.Enabled -ne 'True' -or $rule.Action -ne 'Block' -or $rule.Direction -ne 'Outbound' -or $filter.Program -ne $prog) { throw "Firewall rule $name is not in force" }
    }
    Say "Firewall on; outbound blocked for $n program(s) in the install"
}

function Reset-GameState {
    if (Test-Path -LiteralPath $script:mlLogs) { Get-ChildItem -LiteralPath $script:mlLogs -File | Remove-Item -Force -ErrorAction SilentlyContinue }
    Get-ChildItem -LiteralPath $script:mlDir -Filter 'compat-report-*.json' -File -Recurse -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue
    foreach ($d in $script:crashDirs) { if (Test-Path -LiteralPath $d) { Remove-Item -LiteralPath $d -Recurse -Force -ErrorAction SilentlyContinue } }
}

# ---- evidence of an attempt that was lost to the Steam load error or an early exit ---------------------------------
# Held in memory as read, written scrubbed by Write-AttemptEvidence once the persona is known.
# Read-only: files are read, windows are enumerated and their text read. Nothing is clicked,
# typed or sent to a window, and no window is closed.
$script:evidence = [ordered]@{}
$evidenceProcRx = '^(steam|gameoverlayui|StarRupture|UnrealCEF|CrashReport|WerFault)'
# The Steam client logs that can hold the load error. connection_log is left out.
$steamEvidenceLogs = @('content_log.txt', 'console_log.txt', 'bootstrap_log.txt', 'compat_log.txt', 'gameprocess_log.txt')

function Add-Evidence([string]$Name, [scriptblock]$Get) {
    try { $script:evidence[($Name -replace '[^\w.-]', '_')] = ((& $Get) -join "`n") }
    catch { Say "Attempt evidence: $Name not captured ($($_.Exception.Message))" }
}

function Get-DirListing([string]$Dir) {
    if (-not (Test-Path -LiteralPath $Dir)) { return "$Dir : not there" }
    $items = @(Get-ChildItem -LiteralPath $Dir -Recurse -File -Force -ErrorAction SilentlyContinue)
    "$Dir : $($items.Count) file(s)"
    foreach ($f in $items) { "  {0}  {1} bytes  {2:o}" -f $f.FullName.Substring($Dir.Length).TrimStart('\'), $f.Length, $f.LastWriteTimeUtc }
}

# The visible windows of Steam and the game, as Win32 reports them, then the dialogs among
# them as UI Automation reports them (names and values only). UI Automation is read by Windows
# PowerShell in a child of a job, which is dropped if it takes more than 20 s: that one has the
# UI Automation assemblies whichever PowerShell runs the rig.
function Get-WindowReport {
    $names = @{}
    foreach ($p in @(Get-Process -ErrorAction SilentlyContinue)) { if ($p.ProcessName -match $evidenceProcRx) { $names[[int]$p.Id] = $p.ProcessName } }
    'Visible windows of Steam and the game processes (EnumWindows, GetWindowText):'
    foreach ($l in @([RigWin]::Snapshot())) {
        if ($l -match '^pid=(\d+) visible=True ' -and $names.ContainsKey([int]$Matches[1])) {
            $line = "proc=$($names[[int]$Matches[1]]) $l"
            if ($line.Length -gt 2000) { $line.Substring(0, 2000) + '...' } else { $line }
        }
    }
    ''
    'Dialogs as UI Automation reads them (name, class, value):'
    $uia = {
        Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
        $all = [Windows.Automation.Condition]::TrueCondition
        foreach ($w in [Windows.Automation.AutomationElement]::RootElement.FindAll([Windows.Automation.TreeScope]::Children, $all)) {
            $c = $w.Current
            if ($Pids -notcontains $c.ProcessId -or $c.ClassName -like 'Chrome_*' -or $c.ClassName -like 'Cef*') { continue }
            if ($c.ClassName -ne '#32770' -and $c.Name -notmatch '(?i)error|crash|fatal|exception') { continue }
            "window pid=$($c.ProcessId) class=$($c.ClassName) name=[$($c.Name)]"
            $n = 0
            foreach ($e in $w.FindAll([Windows.Automation.TreeScope]::Descendants, $all)) {
                if (++$n -gt 200) { '  ...'; break }
                $value = ''
                $pattern = $null
                if ($e.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern, [ref]$pattern)) { $value = $pattern.Current.Value }
                "  $($e.Current.ControlType.ProgrammaticName) class=$($e.Current.ClassName) name=[$($e.Current.Name)] value=[$value]"
            }
        }
    }
    $job = $null
    try {
        $uiaText = "`$Pids = [int[]]@($(@($names.Keys) -join ','))`n" + $uia.ToString()
        $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($uiaText))
        $job = Start-Job -ArgumentList $encoded -ScriptBlock { param($e) & (Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe') -NoProfile -NonInteractive -EncodedCommand $e 2>&1 | ForEach-Object { "$_" } }
        if (Wait-Job -Job $job -Timeout 20) { @(Receive-Job -Job $job) } else { 'UI Automation did not answer in 20 s' }
    } catch { "UI Automation could not be read: $($_.Exception.Message)" }
    finally { if ($job) { Stop-Job -Job $job -ErrorAction SilentlyContinue; Remove-Job -Job $job -Force -ErrorAction SilentlyContinue } }
}

# Called before the relaunch clears the loader's logs and the crash folders. Never throws.
function Save-AttemptEvidence($Attempt) {
    try {
        $since = ([DateTimeOffset]::Parse($Attempt.started_utc)).LocalDateTime.AddSeconds(-15)
        Add-Evidence 'dialog.txt' {
            "Attempt $($Attempt.n) ended after $($Attempt.seconds) s: $($Attempt.end)"
            "Dialog text as the rig read it: $($Attempt.dialog)"
            ''
            Get-WindowReport
        }
        if (Test-Path -LiteralPath $script:mlLogs) {
            foreach ($f in @(Get-ChildItem -LiteralPath $script:mlLogs -File)) {
                Add-Evidence $f.Name.ToLower() { Get-Tail (Read-Shared $f.FullName) 3000 }
            }
        }
        foreach ($name in $steamEvidenceLogs) {
            $p = Join-Path $steamLogs $name
            if (Test-Path -LiteralPath $p) {
                Add-Evidence "steam-$name" {
                    $lines = @(Get-LogWindow (Read-Shared $p) $since 400)
                    if ($lines.Count) { $lines } else { "(no lines at or after $($since.ToString('yyyy-MM-dd HH:mm:ss')) local time)" }
                }
            }
        }
        foreach ($d in $script:gameLogDirs.GetEnumerator()) {
            if (-not (Test-Path -LiteralPath $d.Value)) { continue }
            $newest = Get-ChildItem -LiteralPath $d.Value -Filter *.log -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTimeUtc -Descending | Select-Object -First 1
            if ($newest) { Add-Evidence "$($d.Key)-$($newest.Name)" { Get-Tail (Read-Shared $newest.FullName) 400 } }
        }
        Add-Evidence 'game-files.txt' {
            foreach ($d in $script:gameLogDirs.GetEnumerator()) { "$($d.Key):"; Get-DirListing $d.Value }
            foreach ($d in $script:crashDirs) { 'crashes:'; Get-DirListing $d }
        }
        Say "Attempt $($Attempt.n) evidence kept in memory: $(@($script:evidence.Keys).Count) file(s)"
    } catch { Say "Attempt evidence: not captured ($($_.Exception.Message))" }
}

# After the persona is known, so the scrub covers it. Never throws.
function Write-AttemptEvidence([string]$Folder) {
    if (-not $script:evidence.Count) { return }
    try {
        $dir = Join-Path $OutDir $Folder
        New-Item -ItemType Directory -Force $dir | Out-Null
        foreach ($k in @($script:evidence.Keys)) {
            [IO.File]::WriteAllText((Join-Path $dir $k), (Scrub $script:evidence[$k]), (New-Object Text.UTF8Encoding $false))
        }
        Say "Attempt evidence written: $($script:evidence.Count) file(s) in $Folder"
    } catch { Say "Attempt evidence: not written ($($_.Exception.Message))" }
}

function Stop-Game {
    Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match $gameRx } | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 5
}

# One launch, watched until the boot has settled, the game is gone, a dialog stops it or the
# cap runs out. Returns the facts boot.json holds.
function Invoke-Attempt([int]$Number) {
    Reset-GameState
    $ml = Join-Path $script:mlLogs 'ModLoader.log'
    $env:SteamAppId = $appId
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $started = (Get-Date).ToUniversalTime()
    try { $proc = Start-Process -FilePath $script:exe -ArgumentList $GameArgs -WorkingDirectory $script:bin -PassThru }
    finally { Remove-Item Env:SteamAppId -ErrorAction SilentlyContinue }
    $null = $proc.Handle
    $a = [ordered]@{
        n = $Number; started_utc = $started.ToString('o'); process_found = $false; process_found_s = $null; exited_early = $false; exit_code = $null
        alive_at_end = $false; boot_finished_s = $null; peak_working_set_mb = 0; dialog = $null; load_error = $false; end = ''; seconds = 0
    }
    $doneAt = $null; $dialogAt = $null; $crashAt = $null; $peak = 0.0; $job = $null
    while ($true) {
        Start-Sleep -Seconds 2
        $t = [int]$sw.Elapsed.TotalSeconds
        $proc.Refresh()
        if (-not $a.process_found -and (Get-Process -Id $proc.Id -ErrorAction SilentlyContinue)) { $a.process_found = $true; $a.process_found_s = $t }
        if ($proc.HasExited) { $a.exited_early = $true; $a.exit_code = $proc.ExitCode; $a.end = "the game exited with code $($proc.ExitCode)"; break }
        try { $peak = [math]::Max($peak, $proc.WorkingSet64 / 1MB) } catch { }
        if ($PayloadScript -and -not $job -and $a.process_found) {
            $job = Start-Job -FilePath $PayloadScript -ArgumentList $proc.Id, $script:bin, (Resolve-Path -LiteralPath $OutDir).Path
            Say "Payload started at $t s"
        }
        if ($job) { foreach ($l in @(Receive-Job -Job $job -ErrorAction SilentlyContinue)) { Say "payload: $l" } }

        $pids = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -like 'StarRupture*' } | ForEach-Object { $_.Id })
        $dlg = Find-GameDialog @([RigWin]::Snapshot()) $pids
        if ($dlg -and $dlg.Kind -eq 'load-error') { $a.load_error = $true; $a.dialog = $dlg.Title + ': ' + $dlg.Text; $a.end = 'Steam Error dialog (Application load error)'; break }
        if ($dlg -and -not $dialogAt) { $dialogAt = $t; $a.dialog = $dlg.Title; Say "Dialog '$($dlg.Title)' at $t s" }
        # The dialog holds the process open; give the loader's log a moment, then stop.
        if ($dialogAt -and ($t - $dialogAt) -ge 5) { $a.end = "dialog '$($a.dialog)'"; break }

        if ($PayloadScript) {
            if ($job -and $job.State -notin 'Running', 'NotStarted') {
                foreach ($l in @(Receive-Job -Job $job -ErrorAction SilentlyContinue)) { Say "payload: $l" }
                $a.end = if ($job.State -eq 'Completed') { 'settled' } else { "payload failed: $($job.ChildJobs[0].JobStateInfo.Reason.Message)" }
                break
            }
            if ($t -ge $AttemptCapSec) { $a.end = "the payload did not finish in $AttemptCapSec s"; break }
            continue
        }
        $text = if (Test-Path -LiteralPath $ml) { try { Read-Shared $ml } catch { '' } } else { '' }
        if (-not $crashAt -and $text -match 'FATAL ENGINE CRASH') { $crashAt = $t; Say "Fatal crash in the log at $t s" }
        if ($crashAt -and ($t - $crashAt) -ge 15) { $a.end = 'fatal crash in the log'; break }
        if (-not $doneAt -and $text -match 'Boot sequence finished') { $doneAt = $t; $a.boot_finished_s = $t; Say "Boot sequence finished at $t s; settling $SettleSec s" }
        if ($doneAt -and ($t - $doneAt) -ge $SettleSec) { $a.end = 'settled'; break }
        # The cap bounds the boot only.
        if (-not $doneAt -and $t -ge $AttemptCapSec) { $a.end = "no 'Boot sequence finished' in $AttemptCapSec s"; break }
    }
    if ($job) { Stop-Job -Job $job -ErrorAction SilentlyContinue; Remove-Job -Job $job -Force -ErrorAction SilentlyContinue }
    if (-not $a.exited_early) { $a.alive_at_end = $true }
    $a.peak_working_set_mb = [int]$peak
    $a.seconds = [int]$sw.Elapsed.TotalSeconds
    Say "Attempt $Number ended at $($a.seconds) s: $($a.end)"
    return $a
}

function Invoke-Launch {
    $exeItem = Get-ChildItem -LiteralPath $InstallDir -Recurse -Filter 'StarRuptureGameSteam-Win64-Shipping.exe' -File | Select-Object -First 1
    if (-not $exeItem) { throw "StarRuptureGameSteam-Win64-Shipping.exe not found under $InstallDir" }
    $script:exe = $exeItem.FullName
    $script:bin = $exeItem.DirectoryName
    $script:mlDir = Join-Path $script:bin 'ModLoader'
    $script:mlLogs = Join-Path $script:mlDir 'Logs'
    $script:updater = Join-Path $script:mlDir 'StarRupture-ModLoader-Updater.exe'
    # With a payload there is no loader and no updater: the program check below covers the game only.
    if ($PayloadScript) { $script:updater = $script:exe }
    $gameRoot = (Get-Item $script:bin).Parent.Parent.FullName
    $script:crashDirs = @((Join-Path $gameRoot 'Saved\Crashes'), (Join-Path $env:LOCALAPPDATA 'StarRupture\Saved\Crashes'))
    $script:gameLogDirs = [ordered]@{ game = (Join-Path $gameRoot 'Saved\Logs'); localappdata = (Join-Path $env:LOCALAPPDATA 'StarRupture\Saved\Logs') }
    if (-not $PayloadScript -and -not (Test-Path -LiteralPath (Join-Path $script:bin 'dwmapi.dll'))) { throw 'The loader is not installed (no dwmapi.dll)' }
    New-Item -ItemType Directory -Force $OutDir | Out-Null
    $OutDir = (Resolve-Path $OutDir).Path

    # The ids, from the install's login, for the scrub and the leak gate. steamcmd has exited.
    $console = Join-Path $root 'logs\console_log.txt'
    $id32 = if ((Test-Path -LiteralPath $console) -and ((Read-Shared $console) -match '\[U:1:(\d+)\]')) { $Matches[1] } else { '' }
    $script:id64 = if ($cacheText -match '"SteamID"\s+"(7656119\d{10})"') { $Matches[1] } elseif ($id32) { "$(76561197960265728L + [long]$id32)" } else { '' }
    if (-not $id32 -and $script:id64) { $id32 = "$([long]$script:id64 - 76561197960265728L)" }
    $script:id32 = $id32
    if (-not $script:id64) { throw 'The CI account SteamID could not be read from the saved login' }
    Add-Secret $id32 -Gate
    Add-Secret $script:id64
    Get-Process steamcmd -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath (Join-Path $root 'config') -Recurse -Force -ErrorAction SilentlyContinue

    # The rule set comes from the install itself; the game and the updater must be in it.
    $exes = Get-InstallExes $InstallDir
    foreach ($must in $script:exe, $script:updater) {
        if ($exes -notcontains $must) { throw "$(Split-Path $must -Leaf) is not among the install's programs; the firewall rules would miss it" }
    }
    Enable-Firewall $exes
    if (-not $PayloadScript) { Set-Content -LiteralPath (Join-Path $script:mlDir 'modloader.ini') -Value (New-IniText) -Encoding ascii -NoNewline }
    Set-Content -LiteralPath (Join-Path $script:bin 'steam_appid.txt') -Value $appId -Encoding ascii -NoNewline
    $hashes = Get-DllHashes $script:bin
    Say "$(@($hashes.Keys).Count) loader and plugin binaries hashed"

    Install-SteamClient
    Invoke-Bootstrap
    Stop-Steam
    Write-ClientLogin
    Start-Steam
    $login = Wait-ClientLogin
    if ($login -eq 'denied') { Stop-WithLogin 'Steam rejected the saved CI login: run steam-ci-login.ps1 -Renew' }
    if ($login -eq 'guard') { Stop-WithLogin 'Steam asked for a Guard code; the saved CI login is not accepted' }
    if ($login -ne 'live') { Stop-WithLogin "The Steam client did not sign in from the saved login ($login)" }

    $attempts = @()
    $last = $null
    for ($n = 1; $n -le (1 + $MaxRelaunch); $n++) {
        $last = Invoke-Attempt $n
        $attempts += , $last
        if (-not (Test-AttemptLost $last $EarlyExitSec) -or $n -gt $MaxRelaunch) { break }
        # The relaunch clears the loader's logs and the crash folders: keep attempt 1's first.
        if ($n -eq 1 -and -not $PayloadScript) { Save-AttemptEvidence $last }
        Say "Attempt ${n} lost ($($last.end)): stopping the game and launching it again"
        Stop-Game
    }

    # Facts first, then the stop: what the game was doing when the rig ended it.
    $dialogTitle = if ($last.dialog) { Scrub $last.dialog } else { $null }
    $aliveAtEnd = [bool]$last.alive_at_end
    Stop-Game
    # Steam writes the persona out as it shuts down; the game is stopped, so nothing needs it now.
    Stop-Steam
    $after = Get-DllHashes $script:bin
    $dll = [ordered]@{}
    foreach ($k in @($hashes.Keys) + @($after.Keys | Where-Object { -not $hashes.Contains($_) })) {
        $dll[$k] = [ordered]@{ before = $(if ($hashes.Contains($k)) { $hashes[$k] } else { '' }); after = $(if ($after.Contains($k)) { $after[$k] } else { '' }) }
    }
    $crashFiles = @()
    foreach ($d in $script:crashDirs) { if (Test-Path -LiteralPath $d) { $crashFiles += @(Get-ChildItem -LiteralPath $d -Recurse -File | ForEach-Object { $_.Name }) } }
    $compatFiles = @(Get-ChildItem -LiteralPath $script:mlDir -Filter 'compat-report-*.json' -File -Recurse -ErrorAction SilentlyContinue)
    $compat = @($compatFiles | ForEach-Object { $_.Name })

    $persona = Read-Personas
    foreach ($n in $persona.Names) { Add-Secret $n -Gate }
    if (-not $persona.Known) { Set-Hold "The Steam persona name could not be determined ($($persona.Why)), so the logs were not uploaded and nothing from them was published." }
    foreach ($f in @(@('ModLoader.log', 'modloader.log'), @('Proxy.log', 'proxy.log'), @('AutoUpdate.log', 'autoupdate.log'))) {
        $p = Join-Path $script:mlLogs $f[0]
        if (Test-Path -LiteralPath $p) { [IO.File]::WriteAllText((Join-Path $OutDir $f[1]), (Scrub (Read-Shared $p)), (New-Object Text.UTF8Encoding $false)) }
    }
    # The verdict judges a compatibility report by what it says, so it needs the file itself.
    foreach ($f in $compatFiles) { [IO.File]::WriteAllText((Join-Path $OutDir $f.Name), (Scrub (Read-Shared $f.FullName)), (New-Object Text.UTF8Encoding $false)) }
    # The loader's dump of its declared features, when it wrote one: one file per live build, named for the game CL
    # inside it. A loader that does not write the dump yet leaves none, and that is recorded, not failed.
    $declared = $null
    $dumpPath = Join-Path $script:mlLogs 'declared-features.v1.txt'
    if (-not $PayloadScript -and (Test-Path -LiteralPath $dumpPath)) {
        $dumpText = Read-Shared $dumpPath
        $declared = Get-DeclaredFeaturesName $dumpText
        if ($declared) { [IO.File]::WriteAllText((Join-Path $OutDir $declared), (Scrub $dumpText), (New-Object Text.UTF8Encoding $false)) }
        else { Say 'The loader wrote declared-features.v1.txt but it has no valid game_cl line; it was not kept' }
    }
    Write-AttemptEvidence 'attempt1'
    $boot = [ordered]@{
        label = 'client'; started_utc = $last.started_utc; launched_args = $GameArgs
        process_found = [bool]$last.process_found; process_found_s = $last.process_found_s
        exited_early = [bool]$last.exited_early; exit_code = $last.exit_code; alive_at_end = $aliveAtEnd
        boot_finished_s = $last.boot_finished_s; peak_working_set_mb = $last.peak_working_set_mb
        crash_files = @($crashFiles); crash_dialog = $dialogTitle; compat_reports = @($compat); declared_features = $declared
        relaunches = $attempts.Count - 1
        attempts = @($attempts | ForEach-Object { [ordered]@{ n = $_.n; seconds = $_.seconds; end = $_.end; steam_load_error = $_.load_error } })
    }
    [IO.File]::WriteAllText((Join-Path $OutDir 'dll-hashes.json'), ($dll | ConvertTo-Json -Depth 4), (New-Object Text.UTF8Encoding $false))
    [IO.File]::WriteAllText((Join-Path $OutDir 'boot.json'), (Scrub ($boot | ConvertTo-Json -Depth 5)), (New-Object Text.UTF8Encoding $false))
    Say "Recorded $($attempts.Count) attempt(s); the last: $($last.end)"
}

$failed = $false
try {
    # Before anything is installed or launched: only a .ps1 inside the checked-out repository runs.
    if ($PayloadScript) { $PayloadScript = Resolve-PayloadScript $PayloadScript $env:GITHUB_WORKSPACE (Get-Location).ProviderPath }
    switch ($Phase) {
        'Install' { Install-Client }
        'Launch' { Invoke-Launch }
    }
} catch {
    $failed = $true
    $msg = Scrub "$($_.Exception.Message)"
    Write-Host "::error::$msg"
    Set-Reason $msg
} finally {
    $cacheBytes = $null; $cacheText = $null
    # steamcmd's login cache: gone as soon as the install is done.
    if ($Phase -eq 'Install') { Remove-Item -LiteralPath (Join-Path $root 'config\config.vdf') -Force -ErrorAction SilentlyContinue }
}
if ($failed) { exit 1 }
