# Retries for the downloads of loader files and commits. Dot-source it in a step.
#
# GitHub can answer 503 for minutes at a time, so the waits grow and add up to 10 minutes. One budget is shared by
# every call of the step, so a long outage costs a step 10 minutes once, not once per file. Only a transient failure
# is tried again: 408, 429, a 5xx, or a request that got no answer. A 404 or 401 is thrown at once, as it came.

$script:RetryWaits = @(15, 30, 60, 120, 180, 195)
$script:RetryUsed = 0

function Test-TransientError($Failure) {
  $resp = $Failure.Exception.PSObject.Properties['Response']
  if ($resp -and $resp.Value) {
    $code = [int]$resp.Value.StatusCode
    return ($code -eq 408 -or $code -eq 429 -or $code -ge 500)
  }
  # Exact type names: a subclass of IOException (file or directory not found) is not a network failure.
  $network = 'System.Net.Http.HttpRequestException', 'System.Net.Http.HttpIOException', 'System.Net.WebException',
    'System.Net.Sockets.SocketException', 'System.Threading.Tasks.TaskCanceledException', 'System.TimeoutException', 'System.IO.IOException'
  for ($e = $Failure.Exception; $e; $e = $e.InnerException) {
    if ($network -contains $e.GetType().FullName) { return $true }
  }
  return $false
}

function Invoke-WithRetry([scriptblock]$Call) {
  while ($true) {
    try { return (& $Call) }
    catch {
      if ($script:RetryUsed -ge $script:RetryWaits.Count -or -not (Test-TransientError $_)) { throw }
      $wait = $script:RetryWaits[$script:RetryUsed]
      $script:RetryUsed++
      Write-Host "transient failure, trying again in $wait s: $($_.Exception.Message)"
      Start-Sleep -Seconds $wait
    }
  }
}
