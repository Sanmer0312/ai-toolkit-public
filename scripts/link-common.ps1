#Requires -Version 5.1
<#
.SYNOPSIS
    install.ps1 共用的链接原语。

.DESCRIPTION
    公共仓的 install.ps1 与私有仓根目录的 install.ps1 都 dot-source 这一份。
    两份入口各自持有「装什么」的表，但「怎么建链接」只在这里实现一次——
    hardlink inode 判断这类坑修一处就该两处都好。

    目录用 junction（不需要管理员）；散文件用 hardlink（同一卷、不需要管理员）。
    hardlink 失败（跨卷、ReFS）时由调用方回退到复制。
#>

function Say([string]$msg, [string]$color = 'Gray') { Write-Host $msg -ForegroundColor $color }

function Backup-Existing([string]$path) {
    if (-not (Test-Path -LiteralPath $path)) { return }
    $bak = "$path.bak-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
    Move-Item -LiteralPath $path -Destination $bak
    Say "      备份 → $bak" 'DarkYellow'
}

function Test-LinkTo([string]$path, [string]$target) {
    $item = Get-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
    if ($null -eq $item) { return $false }
    if ($item.LinkType -ne 'Junction' -and $item.LinkType -ne 'SymbolicLink') { return $false }
    $cur = @($item.Target)
    if ($cur.Count -ne 1) { return $false }
    $a = [System.IO.Path]::GetFullPath($cur[0]).TrimEnd('\')
    $b = [System.IO.Path]::GetFullPath($target).TrimEnd('\')
    return ($a -ieq $b)
}

function Set-Junction([string]$link, [string]$target, [bool]$DryRun) {
    if (-not (Test-Path -LiteralPath $target)) {
        Say "    [跳过] 目标不存在：$target" 'Red'; return
    }
    if (Test-LinkTo $link $target) { Say "    [已是] $link" 'DarkGray'; return }
    if ($DryRun) { Say "    [dry] junction $link → $target" 'DarkGray'; return }

    $parent = Split-Path -Parent $link
    if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
    Backup-Existing $link
    New-Item -ItemType Junction -Path $link -Target $target | Out-Null
    Say "    [链接] $link → $target" 'Green'
}

function Test-SameInode([string]$target, [string]$candidate) {
    # 硬链的 Get-Item .Target 不可靠：它报的是同一个 inode 的任意一个兄弟名字，
    # 不是「这条链指向谁」。用 fsutil 列出目标 inode 的全部名字再比对。
    $names = & fsutil hardlink list $target 2>$null
    if ($LASTEXITCODE -ne 0 -or -not $names) { return $false }
    # fsutil 打的是卷内路径（\Users\...，无盘符），GetFullPath 给的是带盘符的路径，两边都去掉盘符再比
    $want = ([System.IO.Path]::GetFullPath($candidate) -replace '^[A-Za-z]:', '').TrimStart('\')
    foreach ($n in $names) {
        if ($n.TrimStart('\') -ieq $want) { return $true }
    }
    return $false
}

function Set-LinkedFile([string]$link, [string]$target, [bool]$ForceCopy, [bool]$DryRun) {
    if (-not (Test-Path -LiteralPath $target)) {
        Say "    [跳过] 源不存在：$target" 'Red'; return
    }
    $parent = Split-Path -Parent $link
    if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }

    $existing = Get-Item -LiteralPath $link -Force -ErrorAction SilentlyContinue
    $isLinkToTarget = $false
    $sameContent = $false
    if ($null -ne $existing) {
        $isLinkToTarget = Test-SameInode $target $link
        $sameContent = ((Get-FileHash -LiteralPath $link -Algorithm SHA256).Hash -eq
                        (Get-FileHash -LiteralPath $target -Algorithm SHA256).Hash)
    }

    # 想建硬链时，「内容相同」不等于「已装好」——独立副本迟早会分家，必须换成同一个 inode。
    $done = if ($ForceCopy) { $null -ne $existing -and $sameContent } else { $isLinkToTarget }
    if ($done) { Say "    [已是] $link" 'DarkGray'; return }
    if ($DryRun) { Say "    [dry] 替换 $link" 'DarkGray'; return }

    if ($null -ne $existing) {
        if ($sameContent) { Remove-Item -LiteralPath $link -Force }   # 内容已在仓库里，无需备份
        else { Backup-Existing $link }
    }

    if (-not $ForceCopy) {
        try {
            New-Item -ItemType HardLink -Path $link -Target $target -ErrorAction Stop | Out-Null
            Say "    [硬链] $link" 'Green'
            return
        }
        catch {
            Say "    hardlink 失败，退回复制：$($_.Exception.Message)" 'DarkYellow'
        }
    }
    Copy-Item -LiteralPath $target -Destination $link
    Say "    [复制] $link" 'Green'
}
