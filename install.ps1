#Requires -Version 5.1
<#
.SYNOPSIS
    把本仓（公共部分）链接进 pi / Claude Code 的用户级目录。

.DESCRIPTION
    目录用 junction（New-Item -ItemType Junction），散文件用 hardlink；
    两者都不需要管理员权限，也不产生第二份副本。
    hardlink 失败（跨卷、ReFS 等）时退回复制，由 check.ps1 负责发现漂移。

    已存在的真实目录/文件不删除，重命名为 <名字>.bak-<时间戳>。

.PARAMETER Home
    用户目录，默认 $env:USERPROFILE。测试时指向沙箱目录。

.PARAMETER Copy
    散文件一律复制，不建 hardlink。

.PARAMETER DryRun
    只打印将要做什么。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1 -DryRun
    powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1
#>
[CmdletBinding()]
param(
    [Alias('Home')][string]$UserHome = $env:USERPROFILE,
    [switch]$Copy,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$Repo = $PSScriptRoot
. (Join-Path $Repo 'scripts\link-common.ps1')

# ---- 目录：整棵接管 ------------------------------------------------
$dirLinks = @(
    @{ Link = Join-Path $UserHome '.pi\agent\hooks'; Target = Join-Path $Repo 'hooks'         },
    @{ Link = Join-Path $UserHome '.pi\agent\tools'; Target = Join-Path $Repo 'tools'         },
    @{ Link = Join-Path $UserHome '.agents\skills';  Target = Join-Path $Repo 'skills\agents' },
    @{ Link = Join-Path $UserHome '.claude\skills';  Target = Join-Path $Repo 'skills\claude' }
)

# ---- 散文件：extensions 目录被 npm 包共用，只链自己的四个 ------------------
$fileLinks = @(
    @{ Link = Join-Path $UserHome '.pi\agent\extensions\auto-allow.ts';         Target = Join-Path $Repo 'extensions\auto-allow.ts'         },
    @{ Link = Join-Path $UserHome '.pi\agent\extensions\claude-project-dir.ts'; Target = Join-Path $Repo 'extensions\claude-project-dir.ts' },
    @{ Link = Join-Path $UserHome '.pi\agent\extensions\claude-skill-alias.ts'; Target = Join-Path $Repo 'extensions\claude-skill-alias.ts' },
    @{ Link = Join-Path $UserHome '.pi\agent\extensions\memory-caretaker.ts';   Target = Join-Path $Repo 'extensions\memory-caretaker.ts'   }
)

Say "仓库      $Repo"
Say "用户目录  $UserHome"
if ($DryRun) { Say '模式      演练（不改任何东西）' 'DarkYellow' }
Say ''

Say '目录（junction）'
foreach ($l in $dirLinks) { Set-Junction $l.Link $l.Target $DryRun.IsPresent }

Say ''
Say '散文件（hardlink / 复制）'
foreach ($f in $fileLinks) { Set-LinkedFile $f.Link $f.Target $Copy.IsPresent $DryRun.IsPresent }

Say ''
Say '剩下几步不能自动完成：'
Say '  1. 把 settings.hooks.json 的 hooks 段合并进 ~/.claude/settings.json（不要覆盖其它键）。'
Say '     CC 与 pi 共用这份注册；现成条目在仓库 settings.hooks.json。'
Say '  2. 闸门需要 bash 与 Python 3.10+（hooks/*.py 用标准库，无第三方依赖）。'
Say '  3. auto-allow.ts 只有在装了 @gotgenes/pi-permission-system 并配置 authorizerChain 时才生效；'
Say '     详见本仓 README 的「可选依赖」。'
Say ''
Say '装完跑一次：check.cmd（或 powershell -NoProfile -ExecutionPolicy Bypass -File check.ps1）'
