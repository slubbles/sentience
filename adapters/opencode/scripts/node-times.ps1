$ErrorActionPreference = "SilentlyContinue"
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | ForEach-Object {
  $p = Get-Process -Id $_.ProcessId
  $cmd = $_.CommandLine
  $short = if ($cmd -match 'playwright') { 'playwright-mcp' } elseif ($cmd -match 'server-filesystem') { 'filesystem-mcp' } elseif ($cmd -match 'next') { 'next-dev' } else { $cmd.Substring(0, [Math]::Min(60, $cmd.Length)) }
  [pscustomobject]@{ Id = $_.ProcessId; MB = [math]::Round($p.WorkingSet64/1MB); Started = $p.StartTime.ToString('HH:mm:ss'); Kind = $short }
} | Sort-Object Started | Format-Table -AutoSize
