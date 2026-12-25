<#
.SYNOPSIS
    Exercises Codex capture against an isolated simulated UI; never opens a desktop or CLI.
#>
$ErrorActionPreference = 'Stop'
$scratchRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../../../tmp'))
$scratch = Join-Path $scratchRoot ('codex-capture-test-' + [Guid]::NewGuid().ToString('N'))
$subject = Join-Path $PSScriptRoot '../scripts/Capture-CodexPicker.ps1'
$null = New-Item -ItemType Directory -Path $scratch -Force
$mock = Join-Path $scratch 'ui.ps1'
@'
$script:menu = 'models'
$script:model = 1
$script:level = 1
$script:hashReads = 0
function Get-WindowsUiTarget { param($Title, $ProcessName); [pscustomobject]@{Title=$Title} }
function Assert-WindowsUiFocus($Target) { }
function Get-FileHash { param($LiteralPath, $Algorithm)
    $script:hashReads++
    [pscustomobject]@{Hash=$(if ($global:simulateFinalChange -and $script:hashReads -ge 4) {'changed'} else {'baseline'})}
}
function Get-WindowsUiText($Target) {
    $arrow = [char]0x203a
    if ($script:menu -eq 'models') {
        $a = if ($script:model -eq 1) {$arrow} else {' '}
        $b = if ($script:model -eq 2) {$arrow} else {' '}
        if ($global:simulateCutTop -and $script:model -eq 1) { return "Select Model and Effort`n$([char]0x2191)`n$a 1. Example Alpha (default)  First model`n$b 2. Example Beta  Second model`n$([char]0x2193)`nenter select $([char]0xb7) esc back" }
        $second = if ($global:simulateRowChange -and $script:model -eq 3) { 'Example Other' } else { 'Example Beta' }
        # 0.180.0 scrolling list: two of three rows visible, a lone arrow for the hidden one.
        if ($global:simulateScroll -and $script:model -eq 3) {
            return "Select Model and Effort`n$([char]0x2191)`n  2. $second  Second model`n$arrow 3. Example Gamma  Third model`nenter select $([char]0xb7) esc back"
        }
        if ($global:simulateScroll) {
            return "Select Model and Effort`n$a 1. Example Alpha (default)  First model`n$b 2. Example Beta  Second model`n$([char]0x2193)`nenter select $([char]0xb7) esc back"
        }
        return "Select Model and Effort`n$a 1. Example Alpha (default)  First model`n$b 2. Example Beta  Second model`nenter select $([char]0xb7) esc back"
    }
    if ($script:menu -eq 'advanced') { return "Advanced Reasoning`n$arrow 1. Max  Advanced level`nenter default $([char]0xb7) esc back" }
    $name = @('Example Alpha', 'Example Beta', 'Example Gamma')[$script:model - 1]
    $a = if ($script:level -eq 1) {$arrow} else {' '}
    $b = if ($script:level -eq 2) {$arrow} else {' '}
    $rows = "$a 1. Low (default)  Fast"
    if ($script:model -eq 1) { $rows += "`n$b 2. More reasoning$([char]0x2026)  Usage warning" }
    return "Select Reasoning Level for $name`n$rows`nenter default $([char]0xb7) esc back"
}
function Save-WindowsUiSnapshot { param($Target, $OutputPrefix)
    $text = Get-WindowsUiText $Target
    $text | Set-Content -LiteralPath ($OutputPrefix + '.txt')
    [pscustomobject]@{Text=$text}
}
function Send-WindowsUiKey { param($Target, $Key, $ExpectedText)
    if ((Get-WindowsUiText $Target) -notmatch $ExpectedText) { throw 'Incorrect before-state guard' }
    switch ($Key) {
        Down { if ($script:menu -eq 'models') {$script:model++} else {$script:level++} }
        Up { if ($script:menu -eq 'models') {$script:model--} else {$script:level--} }
        Enter {
            if ($script:menu -eq 'models') {$script:menu='effort'; $script:level=1}
            elseif ($script:menu -eq 'effort' -and $script:model -eq 1 -and $script:level -eq 2) {$script:menu='advanced'}
            else {throw 'Capture attempted to confirm a final effort'}
        }
        Escape { if ($script:menu -eq 'advanced') {$script:menu='effort'} else {$script:menu='models'} }
        default { throw 'Unexpected capture key' }
    }
}
function Wait-WindowsUiText { param($Target, $ExpectedText)
    $text = Get-WindowsUiText $Target
    if ($text -notmatch $ExpectedText) {throw 'Expected UI transition not reached'}
    $text
}
'@ | Set-Content -LiteralPath $mock -Encoding UTF8

try {
    foreach ($mode in @('KeyScreens','All','None')) {
        $global:simulateFinalChange = $false
        $output = Join-Path $scratch $mode
        $null = New-Item -ItemType Directory -Path $output
        $result = & $subject -UiHelperPath $mock -WindowTitle 'Fixture' -OutputDirectory $output `
            -ConfigPath 'simulated-config' -ExpectedModelCount 2 -Screenshots $mode | ConvertFrom-Json
        $expectedImages = @{KeyScreens=4; All=8; None=0}[$mode]
        if ($result.CapturedModels.Count -ne 2 -or $result.TextCaptures -ne 8 -or
            $result.Screenshots -ne $expectedImages -or -not $result.ConfigUnchanged) {
            throw 'Capture coverage or screenshot policy was incorrect'
        }
        Write-Output "PASS $mode traversal without confirming an effort"
    }
    $global:simulateScroll = $true
    $output = Join-Path $scratch 'scroll'
    $null = New-Item -ItemType Directory -Path $output
    $result = & $subject -UiHelperPath $mock -WindowTitle 'Fixture' -OutputDirectory $output `
        -ConfigPath 'simulated-config' -ExpectedModelCount 3 | ConvertFrom-Json
    if (($result.CapturedModels.Label -join ',') -ne 'Example Alpha,Example Beta,Example Gamma' -or
        -not (Test-Path (Join-Path $output 'models-top.txt')) -or -not (Test-Path (Join-Path $output 'models-bottom.txt'))) {
        throw 'A scrolling list was not captured in full'
    }
    # The opened list, both list ends, three effort menus and one advanced menu.
    if ($result.Screenshots -ne 7) { throw "KeyScreens saved $($result.Screenshots) images of a scrolling list instead of 7" }
    foreach ($guard in @(@('simulateRowChange', 'changed while the list scrolled'), @('simulateCutTop', 'not the top of the list'))) {
        Set-Variable -Name $guard[0] -Scope Global -Value $true
        $output = Join-Path $scratch $guard[0]
        $null = New-Item -ItemType Directory -Path $output
        $failed = $false
        try {
            $null = & $subject -UiHelperPath $mock -WindowTitle 'Fixture' -OutputDirectory $output `
                -ConfigPath 'simulated-config' -ExpectedModelCount 3 -Screenshots None -WarningAction SilentlyContinue
        } catch {
            if ($_.Exception.Message -notmatch $guard[1]) {throw}
            $failed = $true
        }
        Set-Variable -Name $guard[0] -Scope Global -Value $false
        if (-not $failed) {throw "$($guard[0]) was not refused"}
    }
    $output = Join-Path $scratch 'scroll-short'
    $null = New-Item -ItemType Directory -Path $output
    $failed = $false
    try {
        $null = & $subject -UiHelperPath $mock -WindowTitle 'Fixture' -OutputDirectory $output `
            -ConfigPath 'simulated-config' -ExpectedModelCount 2 -Screenshots None -WarningAction SilentlyContinue
    } catch {
        if ($_.Exception.Message -notmatch 'differs from expected coverage') {throw}
        $failed = $true
    }
    if (-not $failed) {throw 'Rows below the expected count were not noticed'}
    $global:simulateScroll = $false
    Write-Output 'PASS a scrolling list is captured in full and an extra hidden row is refused'

    $global:simulateFinalChange = $true
    $output = Join-Path $scratch 'final-change'
    $null = New-Item -ItemType Directory -Path $output
    $failed = $false
    try {
        $null = & $subject -UiHelperPath $mock -WindowTitle 'Fixture' -OutputDirectory $output `
            -ConfigPath 'simulated-config' -ExpectedModelCount 2 -Screenshots None -WarningAction SilentlyContinue
    } catch {
        if ($_.Exception.Message -notmatch 'before final verification') {throw}
        $failed = $true
    }
    if (-not $failed) {throw 'A final config change incorrectly reported success'}
    Write-Output 'PASS config change after last model rejects success'

    $failed = $false
    try {
        $null = & $subject -UiHelperPath $mock -WindowTitle 'Fixture' -OutputDirectory $output `
            -ConfigPath 'simulated-config' -ExpectedModelCount 2
    } catch {
        if ($_.Exception.Message -notmatch 'new empty evidence directory') {throw}
        $failed = $true
    }
    if (-not $failed) {throw 'Existing evidence was not protected'}
    Write-Output 'PASS refuses to overwrite previous capture evidence'
} finally {
    Remove-Variable -Name simulateFinalChange, simulateScroll, simulateRowChange, simulateCutTop -Scope Global -ErrorAction SilentlyContinue
    $resolved = [IO.Path]::GetFullPath($scratch)
    if (-not $resolved.StartsWith($scratchRoot + [IO.Path]::DirectorySeparatorChar) -or
        (Split-Path -Leaf $resolved) -notlike 'codex-capture-test-*') {throw 'Unsafe fixture cleanup path'}
    Remove-Item -LiteralPath $resolved -Recurse -Force
}
