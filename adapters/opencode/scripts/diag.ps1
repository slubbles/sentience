$ErrorActionPreference = "SilentlyContinue"
"== counts =="
Get-Process | Group-Object ProcessName | Sort-Object Count -Descending | Select-Object -First 12 Name, Count | Format-Table -AutoSize
"== top memory =="
Get-Process | Sort-Object WorkingSet64 -Descending | Select-Object -First 15 ProcessName, Id, @{n="MB";e={[math]::Round($_.WorkingSet64/1MB)}}, @{n="CPUs";e={[math]::Round($_.CPU,1)}} | Format-Table -AutoSize
"== node command lines =="
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Select-Object ProcessId, @{n="MB";e={[math]::Round($_.WorkingSetSize/1MB)}}, CommandLine | Format-List
"== memory =="
$os = Get-CimInstance Win32_OperatingSystem
"free MB: " + [math]::Round($os.FreePhysicalMemory/1024)
"total MB: " + [math]::Round($os.TotalVisibleMemorySize/1024)
