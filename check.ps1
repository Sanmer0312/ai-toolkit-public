#Requires -Version 5.1
<#
.SYNOPSIS
    核对公共部分是否仍然指向本仓库、内容是否一致。

.DESCRIPTION
    只报事实，不下判决：链接是不是还指着本仓库、文件内容是不是还一样、
    两份 harness 技能变体差多少行。
    「差多少行算正常」由人判断——脚本只保证你不必靠记忆去 diff。

    退出码：0 = 没有发现机械性不一致；1 = 有。

.PARAMETER Home
    用户目录，默认 $env:USERPROFILE。
#>
[CmdletBinding()]
param(
    [Alias('Home')][string]$UserHome = $env:USERPROFILE
)

$ErrorActionPreference = 'Stop'
$Repo = $PSScriptRoot
. (Join-Path $Repo 'scripts\link-common.ps1')
$fail = 0

function Say([string]$msg, [string]$color = 'Gray') { Write-Host $msg -ForegroundColor $color }
function Pass([string]$msg) { Say "  [ok]   $msg" 'Green' }
function Fail([string]$msg) { Say "  [不齐] $msg" 'Red'; $script:fail++ }
function Note([string]$msg) { Say "  [观察] $msg" 'DarkGray' }

Say "仓库      $Repo"
Say "用户目录  $UserHome"
Say ''

# ---- 1. 链接 --------------------------------------------------------
Say '链接'
$links = @(
    @{ Link = Join-Path $UserHome '.pi\agent\hooks'; Target = Join-Path $Repo 'hooks'         },
    @{ Link = Join-Path $UserHome '.pi\agent\tools'; Target = Join-Path $Repo 'tools'         },
    @{ Link = Join-Path $UserHome '.agents\skills';  Target = Join-Path $Repo 'skills\agents' },
    @{ Link = Join-Path $UserHome '.claude\skills';  Target = Join-Path $Repo 'skills\claude' }
)

foreach ($l in $links) {
    $item = Get-Item -LiteralPath $l.Link -Force -ErrorAction SilentlyContinue
    if ($null -eq $item) { Fail "$($l.Link) 不存在"; continue }
    if (-not (Test-LinkTo $l.Link $l.Target)) {
        $got = if ($item.LinkType) { @($item.Target)[0] } else { '真实目录（有人拷贝过）' }
        Fail "$($l.Link) 指向 $got，应指向 $($l.Target)"; continue
    }
    Pass "$($l.Link)"
}

# ---- 2. 散文件 ------------------------------------------------------
Say ''
Say '散文件（内容比对，hardlink 或复制都算齐）'
$files = @(
    @{ Link = Join-Path $UserHome '.pi\agent\extensions\auto-allow.ts';         Target = Join-Path $Repo 'extensions\auto-allow.ts'         },
    @{ Link = Join-Path $UserHome '.pi\agent\extensions\claude-project-dir.ts'; Target = Join-Path $Repo 'extensions\claude-project-dir.ts' },
    @{ Link = Join-Path $UserHome '.pi\agent\extensions\claude-skill-alias.ts'; Target = Join-Path $Repo 'extensions\claude-skill-alias.ts' },
    @{ Link = Join-Path $UserHome '.pi\agent\extensions\memory-caretaker.ts';   Target = Join-Path $Repo 'extensions\memory-caretaker.ts'   }
)

foreach ($f in $files) {
    if (-not (Test-Path -LiteralPath $f.Link)) { Fail "$($f.Link) 不存在"; continue }
    $h1 = (Get-FileHash -LiteralPath $f.Link   -Algorithm SHA256).Hash
    $h2 = (Get-FileHash -LiteralPath $f.Target -Algorithm SHA256).Hash
    if ($h1 -eq $h2) { Pass "$($f.Link)" } else { Fail "$($f.Link) 内容与仓库不同" }
}

# ---- 3. 两份 harness 技能变体 ---------------------------------------
Say ''
Say '技能变体（Codex 份 vs Claude/pi 份）'
$agentsDir = Join-Path $Repo 'skills\agents'
$claudeDir = Join-Path $Repo 'skills\claude'
$names = @()
if (Test-Path $agentsDir) { $names += (Get-ChildItem -Directory $agentsDir).Name }
if (Test-Path $claudeDir) { $names += (Get-ChildItem -Directory $claudeDir).Name }
foreach ($n in ($names | Sort-Object -Unique)) {
    $a = Join-Path $agentsDir "$n\SKILL.md"
    $b = Join-Path $claudeDir "$n\SKILL.md"
    if (-not (Test-Path $a)) { Note "$n 只在 claude 份"; continue }
    if (-not (Test-Path $b)) { Note "$n 只在 agents 份"; continue }
    $d = @(Compare-Object (Get-Content -LiteralPath $a) (Get-Content -LiteralPath $b))
    if ($d.Count -eq 0) { Note "$n 两份逐字相同" }
    else { Note "$n 两份差 $($d.Count) 行（预期的 harness 名差异；变了就看一眼）" }
}

# ---- 4. 公共边界 ----------------------------------------------------
Say ''
Say '公共边界（包里不该出现的本机/私有标记）'
# 这些词是私有仓的标记；公共仓出现任何一个都说明导出或 cherry-pick 出了问题。
# 拼接字面量：这段源码本身就在 public/ 里，不拆开的话 check 会把自己报成私有标记。
$markers = @(('250' + '82'), ('C:' + '\Users'), ('my-' + 'game'), ('气' + '渊'), ('Strong' + 'VPN'))
$hits = @()
foreach ($m in $markers) {
    $hits += @(Get-ChildItem -Path $Repo -Recurse -File -ErrorAction SilentlyContinue |
        Where-Object { $_.FullName -notmatch '\\\.git\\' -and $_.FullName -notmatch '\\__pycache__\\' -and $_.Extension -ne '.pyc' } |
        Select-String -Pattern $m -SimpleMatch -List -ErrorAction SilentlyContinue)
}
if ($hits.Count -eq 0) { Pass '没有命中本机/私有标记' }
else {
    foreach ($h in ($hits | Sort-Object Path -Unique)) { Fail "命中私有标记：$($h.Path):$($h.LineNumber)" }
}

Say ''
if ($fail -eq 0) { Say '结论：没有发现机械性不一致。' 'Green' }
else { Say "结论：$fail 处不一致，见上。" 'Red' }
exit $fail
