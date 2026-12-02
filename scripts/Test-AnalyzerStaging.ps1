param(
  [string]$BaseUrl = 'https://cyfsa-navigator-staging.pages.dev',
  [string[]]$PdfPath = @('tests/fixtures/synthetic/03-digital-3-pages.pdf', 'tests/fixtures/synthetic/04-scanned-3-pages.pdf'),
  [string]$EvidencePath
)
$ErrorActionPreference = 'Stop'
# Named wrappers so the offline harness can stub HTTP and timing. A definition here is skipped when the
# harness has already defined its own stub, so the stub takes effect.
if (-not (Test-Path function:Send-AnalyzerRest)) { function Send-AnalyzerRest { param($Method, $Uri, $Headers, $ContentType, $Body, $TimeoutSec) Invoke-RestMethod @PSBoundParameters } }
if (-not (Test-Path function:Send-AnalyzerWeb)) { function Send-AnalyzerWeb { param($Method, $Uri, $Headers, $ContentType, $Body, $TimeoutSec) Invoke-WebRequest @PSBoundParameters } }
if (-not (Test-Path function:Wait-AnalyzerPoll)) { function Wait-AnalyzerPoll { param($Seconds) Start-Sleep -Seconds $Seconds } }
$target = [uri]$BaseUrl
$allowedStagingHost = $target.Host -eq 'cyfsa-navigator-staging.pages.dev'
$allowedImmutableCandidateHost = $target.Host -eq '11e12fe5.cyfsa-navigator-git-staging.pages.dev'
if ($target.Scheme -ne 'https' -or -not $target.IsDefaultPort -or $target.UserInfo -or $target.Query -or $target.Fragment -or $target.AbsolutePath -ne '/' -or -not ($allowedStagingHost -or $allowedImmutableCandidateHost)) { throw 'Only the isolated staging or pinned immutable candidate HTTPS Pages origin is allowed.' }
$BaseUrl = $target.GetLeftPart([UriPartial]::Authority)
if (-not $env:FIREBASE_ID_TOKEN) { throw 'Set FIREBASE_ID_TOKEN locally to a fresh signed-in owner Firebase ID token. Do not paste it into chat.' }
$headers = @{ Authorization = "Bearer $env:FIREBASE_ID_TOKEN" }
$identity = Send-AnalyzerRest -Uri "$BaseUrl/api/_auth-check" -Headers $headers -TimeoutSec 20
if (-not $identity.authenticated) { throw 'A verified Firebase session is required.' }
$evidence = @()
# This performs real provider calls and may reserve/consume credits for non-owner users.
# The verified owner bypass can exercise both modes without spending customer credits.
foreach ($file in $PdfPath) {
  $bytes = [IO.File]::ReadAllBytes((Resolve-Path -LiteralPath $file))
  $payload = @{ fileData = @{ base64 = [Convert]::ToBase64String($bytes); mimeType = 'application/pdf'; fileName = [IO.Path]::GetFileName($file) } } | ConvertTo-Json -Depth 6 -Compress
  $extractionClock = [Diagnostics.Stopwatch]::StartNew()
  $extracted = Send-AnalyzerRest -Method Post -Uri "$BaseUrl/api/extract-text" -Headers $headers -ContentType 'application/json' -Body $payload -TimeoutSec 180
  $extractionClock.Stop()
  if (-not $extracted.extractedText -or $extracted.extractedText.StartsWith('JVBER')) { throw 'Extraction did not produce document text.' }
  if ($extracted.document.complete -eq $false -or @($extracted.pages | Where-Object { $_.status -in @('partial','not_processed') }).Count) { throw 'Extraction is incomplete; no analysis was submitted and no analysis credit was reserved.' }
  Write-Host "Extracted $($extracted.characters) characters; OCR model: $($extracted.document.ocrModel)"
  foreach ($mode in @('fast','full')) {
    $id = 'live_' + [Guid]::NewGuid().ToString('N')
    $body = @{ documentText = $extracted.extractedText; documentName = [IO.Path]::GetFileName($file); mode = $mode; stream = $false; analysisId = $id } | ConvertTo-Json -Depth 6 -Compress
    $analysisClock = [Diagnostics.Stopwatch]::StartNew()
    $accepted = Send-AnalyzerWeb -Method Post -Uri "$BaseUrl/api/analyze" -Headers ($headers + @{ 'X-Analysis-Id' = $id }) -ContentType 'application/json' -Body $body -TimeoutSec 240
    $job = $accepted.Content | ConvertFrom-Json
    if ($accepted.StatusCode -ne 202 -or $job.jobId -ne $id) { throw 'Durable analysis must return HTTP 202 and the submitted job ID.' }
    $deadline = [DateTime]::UtcNow.AddMinutes(6)
    if ($job.jobId) {
      do {
        if ([DateTime]::UtcNow -gt $deadline) { throw "Timed out waiting for existing job $id; do not submit a new chargeable request." }
        Wait-AnalyzerPoll -Seconds 3
        $job = Send-AnalyzerRest -Uri "$BaseUrl/api/analyze/job/$id" -Headers $headers -TimeoutSec 20
        Write-Host "$mode $($job.status) $($job.currentStage)"
        if ($job.status -in @('failed','timed_out')) { throw ($job.error | ConvertTo-Json -Compress) }
      } until ($job.status -eq 'completed')
      $report = $job.report
    } else { $report = $job }
    if (-not $report.fileSummary) { throw "$mode returned no usable structured report." }
    $expectedModel = if ($mode -eq 'fast') { '^claude-sonnet-' } else { '^claude-opus-' }
    if ($report._metadata.modelUsed -notmatch $expectedModel) { throw "$mode returned an unexpected or missing provider model." }
    $analysisClock.Stop()
    $reopened = Send-AnalyzerRest -Uri "$BaseUrl/api/analyze/job/$id" -Headers $headers -TimeoutSec 20
    if (-not $reopened.report.fileSummary) { throw 'Saved report could not be reopened.' }
    if (($report | ConvertTo-Json -Depth 100 -Compress) -ne ($reopened.report | ConvertTo-Json -Depth 100 -Compress)) { throw 'Reopened report differs from the persisted completed report.' }
    $evidence += [ordered]@{ file = [IO.Path]::GetFileName($file); mode = $mode; jobId = $id; model = $report._metadata.modelUsed; extractionMs = $extractionClock.ElapsedMilliseconds; analysisMs = $analysisClock.ElapsedMilliseconds; reopened = $true }
    Write-Host "$mode completed and reopened in $($analysisClock.ElapsedMilliseconds) ms; model $($report._metadata.modelUsed)"
  }
}
if ($EvidencePath) { $evidence | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $EvidencePath -Encoding UTF8 }
