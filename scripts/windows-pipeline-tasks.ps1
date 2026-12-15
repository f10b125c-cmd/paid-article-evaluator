param(
  [Parameter(Mandatory=$true)][ValidateSet('install','status','uninstall')][string]$Mode,
  [Parameter(Mandatory=$true)][string]$ProjectPath,
  [Parameter(Mandatory=$true)][string]$NodePath
)
$ErrorActionPreference = 'Stop'
$names = @('ArticleEvaluator-Pipeline-Hourly', 'ArticleEvaluator-Notifications', 'ArticleEvaluator-Notification-Retries')
if ($Mode -eq 'status') {
  foreach ($name in $names) {
    $task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
    if ($null -eq $task) { [pscustomobject]@{name=$name; state='not_registered'} }
    else {
      $info = Get-ScheduledTaskInfo -TaskName $name
      [pscustomobject]@{name=$name; state=[string]$task.State; lastResult=$info.LastTaskResult; lastRun=$info.LastRunTime; nextRun=$info.NextRunTime; execute=$task.Actions.Execute}
    }
  }
  exit 0
}
if ($Mode -eq 'uninstall') {
  foreach ($name in $names) {
    $existing = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
    if ($null -ne $existing) {
      if ($existing.Description -ne 'Article Evaluator local pipeline') { throw 'TASK_NAME_CONFLICT' }
      Unregister-ScheduledTask -TaskName $name -Confirm:$false
    }
  }
  [pscustomobject]@{status='uninstalled'; tasks=$names}
  exit 0
}
$current = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
$runnerPath = Join-Path $ProjectPath 'scripts/run-windows-scheduled.mjs'
if (!(Test-Path -LiteralPath $NodePath -PathType Leaf) -or !(Test-Path -LiteralPath $runnerPath -PathType Leaf)) { throw 'TASK_LAUNCH_FILE_MISSING' }
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 65) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
$principal = New-ScheduledTaskPrincipal -UserId $current -LogonType Interactive -RunLevel Limited
$hourly = @()
for ($hour = 0; $hour -lt 24; $hour++) { $hourly += New-ScheduledTaskTrigger -Daily -At ([datetime]::Today.AddHours($hour)) }
$daily = @((New-ScheduledTaskTrigger -Daily -At ([datetime]::Today.AddHours(6).AddMinutes(10))))
$retry = @(7,8,9 | ForEach-Object { New-ScheduledTaskTrigger -Daily -At ([datetime]::Today.AddHours($_).AddMinutes(10)) })
$definitions = @(
  @{name=$names[0]; triggers=$hourly; kind='pipeline'},
  @{name=$names[1]; triggers=$daily; kind='notifications'},
  @{name=$names[2]; triggers=$retry; kind='retries'}
)
foreach ($name in $names) {
  $existing = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
  if ($null -ne $existing -and $existing.Description -ne 'Article Evaluator local pipeline') {
    throw 'TASK_NAME_CONFLICT'
  }
}
foreach ($item in $definitions) {
  $script = Join-Path $ProjectPath 'scripts/run-windows-scheduled.mjs'
  $arguments = '"' + $script + '" ' + $item.kind
  $action = New-ScheduledTaskAction -Execute $NodePath -Argument $arguments -WorkingDirectory $ProjectPath
  Register-ScheduledTask -TaskName $item.name -Action $action -Trigger $item.triggers -Settings $settings -Principal $principal -Description 'Article Evaluator local pipeline' -Force | Out-Null
  $registered = Get-ScheduledTask -TaskName $item.name
  if ($registered.Actions.Execute -ne $NodePath -or $registered.Actions.Arguments -ne $arguments) { throw 'TASK_LAUNCH_VERIFICATION_FAILED' }
}
[pscustomobject]@{status='installed'; tasks=$names; user=$current; logon='interactive'}
