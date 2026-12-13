param(
    [ValidateRange(1, 65535)]
    [int]$Port = 4173,
    [string]$Address = "127.0.0.1",
    [switch]$OpenBrowser
)

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent $PSScriptRoot
$serverScript = Join-Path $repoRoot "scripts\serve.py"
$serverArgs = @($serverScript, "--host", $Address, "--port", "$Port")
if ($OpenBrowser) { $serverArgs += "--open" }

if (Get-Command python -ErrorAction SilentlyContinue) {
    & python @serverArgs
} elseif (Get-Command py -ErrorAction SilentlyContinue) {
    & py -3 @serverArgs
} else {
    throw "Python 3.11+ is required to run scripts/serve.py."
}
exit $LASTEXITCODE
