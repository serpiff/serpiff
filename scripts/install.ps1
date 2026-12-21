# Installs serpiff on Windows (docs/design.md section 17, "Tester delivery").
#
# Usage (needs `gh`, and `gh auth login` done), in PowerShell:
#   gh release download -R serpiff/serpiff -p install.ps1 -O - |
#     Out-String | iex
#
# What it does: downloads the setup.exe of the latest release with gh, checks
# it against the SHA-256 digest of the release asset, and runs it. The
# installer (NSIS) puts serpiff in place (run it again to update) and adds
# `serp` to PATH. This script changes neither PATH nor any setting of your
# session.
#
# To try a local file: if SERPIFF_INSTALL_SETUP=<a local setup.exe> is set,
# the gh checks, the download and the digest check are skipped and that file
# is run.
#
# This file is ASCII only, with lines of 78 characters or less, on purpose:
# Windows PowerShell 5.1 reads the output of gh in the code page of the
# console (cp932 and others), which breaks UTF-8 text, and Out-String may wrap
# or cut long lines. So the messages are in English.
#
# All of it is one script block that is run at the last line. If the download
# is cut off, the block does not parse and nothing runs. Functions and
# variables stay in the block, and there is no `exit` (it would close the
# shell, because this is run with iex).
& {
  Set-StrictMode -Off
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  $PSNativeCommandUseErrorActionPreference = $false

  $Repo = 'serpiff/serpiff'
  $AssetPattern = '^serpiff_.*_x64-setup\.exe$'

  function Say([string]$Message) {
    Write-Host $Message
  }

  # Runs a native command, discards its stderr, and returns its stdout lines.
  # The caller reads $LASTEXITCODE. Windows PowerShell 5.1 turns stderr output
  # into an exception under 'Stop', so 'Continue' is set here (local).
  function Invoke-Quiet([string]$Exe, [string[]]$Arguments) {
    $ErrorActionPreference = 'Continue'
    & $Exe @Arguments 2>$null
  }

  function Test-SerpiffRunning {
    $sid = [System.Diagnostics.Process]::GetCurrentProcess().SessionId
    $found = @(Get-Process -Name serpiff -ErrorAction SilentlyContinue |
      Where-Object { $_.SessionId -eq $sid })
    return ($found.Count -gt 0)
  }

  function Assert-NotRunning {
    if (Test-SerpiffRunning) {
      throw 'serpiff is running. Quit it, then run this again.'
    }
  }

  function Get-Sha256([string]$Path) {
    $stream = [System.IO.File]::OpenRead($Path)
    try {
      $sha = [System.Security.Cryptography.SHA256]::Create()
      try {
        $bytes = $sha.ComputeHash($stream)
      } finally {
        $sha.Dispose()
      }
    } finally {
      $stream.Dispose()
    }
    return (($bytes | ForEach-Object { $_.ToString('x2') }) -join '')
  }

  # Returns @{ Path = <setup.exe>; Tag = <release tag, '' for a local file> }.
  function Get-Setup([string]$TempDir) {
    $local = $env:SERPIFF_INSTALL_SETUP
    if ($local) {
      if (-not (Test-Path -LiteralPath $local -PathType Leaf)) {
        throw "The file in SERPIFF_INSTALL_SETUP does not exist: $local"
      }
      $local = (Resolve-Path -LiteralPath $local).ProviderPath
      Say "Using the local setup.exe: $local"
      return @{ Path = $local; Tag = '' }
    }

    $gh = Get-Command gh -CommandType Application `
      -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $gh) {
      throw ("gh (GitHub CLI) was not found. Install it from " +
        "https://cli.github.com/ , run 'gh auth login', then run this again.")
    }
    $ghPath = $gh.Source

    $null = Invoke-Quiet $ghPath @('auth', 'status', '--hostname',
      'github.com')
    if ($LASTEXITCODE -ne 0) {
      throw ("gh is not logged in to GitHub. Run 'gh auth login', " +
        "then run this again.")
    }
    $null = Invoke-Quiet $ghPath @('repo', 'view', $Repo, '--json', 'name')
    if ($LASTEXITCODE -ne 0) {
      throw ("Cannot read $Repo. Check the network and GitHub, and that " +
        "your login has not expired ('gh auth login' again if it has), " +
        "then run this again.")
    }

    $lines = Invoke-Quiet $ghPath @('release', 'view', '-R', $Repo,
      '--json', 'tagName,assets')
    if ($LASTEXITCODE -ne 0) {
      throw ("Could not get the latest release. Check that a release is " +
        "published and that the network works.")
    }
    $release = (@($lines) -join "`n") | ConvertFrom-Json
    $tag = [string]$release.tagName
    if (-not $tag) {
      throw 'Could not get the tag of the latest release.'
    }
    $assets = @($release.assets |
      Where-Object { $_.name -match $AssetPattern })
    if ($assets.Count -eq 0) {
      throw "Release $tag has no serpiff_*_x64-setup.exe."
    }
    if ($assets.Count -gt 1) {
      throw "Release $tag has more than one setup.exe."
    }
    $name = [string]$assets[0].name
    $digest = [string]$assets[0].digest
    if ($digest -notmatch '^sha256:[0-9A-Fa-f]+$') {
      $hint = ''
      if (-not $digest) {
        $hint = ' gh may be old. Update gh (gh --version) and run this again.'
      }
      throw ("Release $tag has no sha256 digest for $name " +
        "(got: '$digest').$hint")
    }
    $expected = $digest.Substring(7).ToLowerInvariant()

    Say "Downloading $name of $tag ..."
    # stderr is kept (progress and errors); stdout must not leak out.
    $null = & $ghPath release download -R $Repo $tag -p $name -D $TempDir
    if ($LASTEXITCODE -ne 0) {
      throw 'The download failed.'
    }
    $path = Join-Path $TempDir $name
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
      throw "The downloaded $name was not found."
    }
    $actual = Get-Sha256 $path
    if ($actual -ne $expected) {
      throw ("The checksum does not match (expected $expected, got " +
        "$actual). The download is broken. Run this again.")
    }
    Say 'The checksum is OK.'
    return @{ Path = $path; Tag = $tag }
  }

  function Install-Serpiff {
    if ($env:OS -ne 'Windows_NT') {
      throw 'This is for Windows only.'
    }
    if (-not [Environment]::Is64BitOperatingSystem) {
      throw 'Only 64-bit (x64) Windows is supported.'
    }
    Assert-NotRunning

    $temp = Join-Path ([System.IO.Path]::GetTempPath()) `
      ('serpiff-install-' + [System.IO.Path]::GetRandomFileName())
    $null = New-Item -ItemType Directory -Path $temp
    try {
      $setup = Get-Setup $temp
      # It may have been started while the file was downloading.
      Assert-NotRunning

      Say 'Starting the installer ...'
      try {
        $proc = Start-Process -FilePath $setup.Path -PassThru
      } catch {
        throw ("Could not start the installer: $($_.Exception.Message) " +
          "(It may be blocked by security software.)")
      }
      # Windows PowerShell 5.1 needs the handle to read ExitCode.
      $null = $proc.Handle
      # Wait in short steps: Ctrl+C cannot stop one long .NET call.
      while (-not $proc.WaitForExit(500)) { }
      if ($proc.ExitCode -ne 0) {
        throw ("The installer did not finish (code $($proc.ExitCode)). " +
          "It may have been cancelled. Run this again to retry.")
      }

      # Not "installed": the installer can also uninstall the same version.
      Say ''
      if ($setup.Tag) {
        Say "The installer of serpiff $($setup.Tag) finished."
      } else {
        Say 'The installer of serpiff finished.'
      }
      Say 'Start serpiff from the Start menu.'
      Say 'To use the serp command, open a new terminal.'
    } finally {
      if (Test-Path -LiteralPath $temp) {
        Remove-Item -LiteralPath $temp -Recurse -Force `
          -ErrorAction SilentlyContinue
        if (Test-Path -LiteralPath $temp) {
          Write-Host "$temp was left behind. Please delete it."
        }
      }
    }
  }

  try {
    Install-Serpiff
  } catch {
    Write-Host "Error: $($_.Exception.Message)" -ForegroundColor Red
  }
}
