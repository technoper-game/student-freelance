param(
    [string]$Message = "chore: deploy and publish updates"
)

$ErrorActionPreference = "Stop"

Write-Host "==> 1. Verifying server syntax..." -ForegroundColor Cyan
node --check server.js

Write-Host "==> 2. Checking git repository status..." -ForegroundColor Cyan
$status = git status --porcelain
if (-not $status) {
    Write-Host "Working tree clean. Pushing latest main branch to origin..." -ForegroundColor Yellow
    git push origin main
    exit 0
}

Write-Host "==> 3. Staging safe project files..." -ForegroundColor Cyan
git add -A

Write-Host "==> 4. Creating commit..." -ForegroundColor Cyan
git commit -m "$Message"

Write-Host "==> 5. Publishing to GitHub (origin/main)..." -ForegroundColor Cyan
git push origin main

Write-Host "==> Published! Any connected hosting service (Render / Railway / CI) will now auto-deploy." -ForegroundColor Green
