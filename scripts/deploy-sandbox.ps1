# Deploy Blanket Run inside the AWS Workshop Studio sandbox (us-east-1)
# Creates ONLY resources permitted by WSParticipantRole:
#   1. Amazon DynamoDB table: blanket-run-table (pk/sk, PAY_PER_REQUEST, TTL on expiresAt)
#   2. IAM role: lambdaDynamoRole with WorkshopLambdaBoundary (read-only DynamoDB + CloudWatch Logs)
#   3. AWS Lambda: blanket-run-app (nodejs22.x, arm64) serving live UI + /api/state + /api/health
#   4. Public Lambda Function URL (read-only sandbox view of the real DynamoDB table)
#
# Full read/write testing against the real DynamoDB table runs using your active WSParticipantRole session.
# On an unrestricted AWS account, use `sam build && sam deploy --guided` with template.yaml instead.

$ErrorActionPreference = 'Stop'
$Region = if ($env:AWS_DEFAULT_REGION) { $env:AWS_DEFAULT_REGION } else { 'us-east-1' }
$Table = 'blanket-run-table'
$RoleName = 'lambdaDynamoRole'
$FnName = 'blanket-run-app'

$Account = (aws sts get-caller-identity --query Account --output text).Trim()
if (-not $Account) { throw 'AWS credentials not active. Set AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY / AWS_SESSION_TOKEN first.' }
$BoundaryArn = "arn:aws:iam::${Account}:policy/WorkshopLambdaBoundary"
Write-Host "Account: $Account | Region: $Region" -ForegroundColor Cyan

# 1. Create DynamoDB table (if not already present)
$tableExists = $true
try { aws dynamodb describe-table --table-name $Table --region $Region *> $null; if ($LASTEXITCODE -ne 0) { $tableExists = $false } } catch { $tableExists = $false }
if (-not $tableExists) {
  Write-Host "1. Creating DynamoDB table '$Table'..." -ForegroundColor Yellow
  aws dynamodb create-table --region $Region --table-name $Table `
    --attribute-definitions AttributeName=pk,AttributeType=S AttributeName=sk,AttributeType=S `
    --key-schema AttributeName=pk,KeyType=HASH AttributeName=sk,KeyType=RANGE `
    --billing-mode PAY_PER_REQUEST | Out-Null
  aws dynamodb wait table-exists --table-name $Table --region $Region
  aws dynamodb update-time-to-live --region $Region --table-name $Table `
    --time-to-live-specification "Enabled=true,AttributeName=expiresAt" | Out-Null
  Write-Host "   Table '$Table' is ACTIVE with TTL on expiresAt." -ForegroundColor Green
} else {
  Write-Host "1. DynamoDB table '$Table' already exists." -ForegroundColor Green
}

# 2. Create/reuse lambdaDynamoRole strictly with WorkshopLambdaBoundary
$roleExists = $true
try { aws iam get-role --role-name $RoleName *> $null; if ($LASTEXITCODE -ne 0) { $roleExists = $false } } catch { $roleExists = $false }
if (-not $roleExists) {
  Write-Host "2. Creating IAM role '$RoleName' with WorkshopLambdaBoundary..." -ForegroundColor Yellow
  $trustFile = [System.IO.Path]::GetTempFileName()
  '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}' | Set-Content -Path $trustFile -Encoding ASCII
  aws iam create-role --role-name $RoleName --assume-role-policy-document "file://$trustFile" --permissions-boundary $BoundaryArn | Out-Null
  Remove-Item $trustFile -Force -ErrorAction SilentlyContinue
  aws iam attach-role-policy --role-name $RoleName --policy-arn $BoundaryArn | Out-Null
  Write-Host "   Waiting 10s for IAM role propagation..."
  Start-Sleep -Seconds 10
} else {
  Write-Host "2. IAM role '$RoleName' already exists." -ForegroundColor Green
}
$RoleArn = (aws iam get-role --role-name $RoleName --query Role.Arn --output text).Trim()

# 3. Package src/ into a Linux-compatible zip (forward slashes!)
Write-Host "3. Packaging src/ into Lambda zip..." -ForegroundColor Yellow
$Root = (Resolve-Path "$PSScriptRoot\..").Path
$SrcDir = Join-Path $Root 'src'
$ZipPath = Join-Path ([System.IO.Path]::GetTempPath()) 'blanket-run-lambda.zip'
if (Test-Path $ZipPath) { Remove-Item $ZipPath -Force }
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::Open($ZipPath, [System.IO.Compression.ZipArchiveMode]::Create)
Get-ChildItem -Path $SrcDir -Recurse -File | ForEach-Object {
  $rel = $_.FullName.Substring($SrcDir.Length + 1).Replace('\', '/')
  [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $_.FullName, $rel, [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null
}
$zip.Dispose()
Write-Host "   Zip created: $ZipPath" -ForegroundColor Green

# 4. Create or update Lambda function
$fnExists = $true
try { aws lambda get-function --function-name $FnName --region $Region *> $null; if ($LASTEXITCODE -ne 0) { $fnExists = $false } } catch { $fnExists = $false }
if (-not $fnExists) {
  Write-Host "4. Creating Lambda function '$FnName' (nodejs22.x, arm64)..." -ForegroundColor Yellow
  aws lambda create-function --region $Region --function-name $FnName `
    --runtime nodejs22.x --architectures arm64 --handler handler.handler `
    --role $RoleArn --zip-file "fileb://$ZipPath" --timeout 10 --memory-size 256 `
    --environment "Variables={TABLE_NAME=$Table,ALLOW_RESET=false,READ_ONLY=true,STALE_MINUTES=120}" | Out-Null
  aws lambda wait function-active-v2 --function-name $FnName --region $Region
} else {
  Write-Host "4. Updating Lambda function '$FnName'..." -ForegroundColor Yellow
  aws lambda update-function-code --region $Region --function-name $FnName --zip-file "fileb://$ZipPath" | Out-Null
  aws lambda wait function-updated-v2 --function-name $FnName --region $Region
  aws lambda update-function-configuration --region $Region --function-name $FnName `
    --environment "Variables={TABLE_NAME=$Table,ALLOW_RESET=false,READ_ONLY=true,STALE_MINUTES=120}" | Out-Null
  aws lambda wait function-updated-v2 --function-name $FnName --region $Region
}
Remove-Item $ZipPath -Force -ErrorAction SilentlyContinue

# 5. Create public Lambda Function URL
$urlExists = $true
try { $FnUrl = (aws lambda get-function-url-config --function-name $FnName --region $Region --query FunctionUrl --output text 2>$null); if ($LASTEXITCODE -ne 0 -or -not $FnUrl) { $urlExists = $false } } catch { $urlExists = $false }
if (-not $urlExists) {
  Write-Host "5. Creating public Lambda Function URL..." -ForegroundColor Yellow
  $FnUrl = (aws lambda create-function-url-config --region $Region --function-name $FnName --auth-type NONE --query FunctionUrl --output text).Trim()
}
$prevPref = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
aws lambda add-permission --region $Region --function-name $FnName --statement-id FunctionURLAllowPublicAccess `
  --action lambda:InvokeFunctionUrl --principal "*" --function-url-auth-type NONE 2>&1 | Out-Null
aws lambda add-permission --region $Region --function-name $FnName --statement-id FunctionURLAllowInvoke `
  --action lambda:InvokeFunction --principal "*" --invoked-via-function-url 2>&1 | Out-Null
$ErrorActionPreference = $prevPref

Write-Host "`nDEPLOYED SUCCESSFULLY!" -ForegroundColor Green
Write-Host "DynamoDB Table : $Table ($Region)"
Write-Host "Lambda Function: $FnName ($Region)"
Write-Host "Live Lambda URL: $FnUrl" -ForegroundColor Cyan
Set-Content -Path (Join-Path $Root '.sandbox-url.txt') -Value $FnUrl -Encoding ASCII
