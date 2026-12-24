$ErrorActionPreference='Stop'
$pw = ConvertTo-SecureString 'Pr0be!2026xyz' -AsPlainText -Force
New-LocalUser probe -Password $pw | Out-Null; Add-LocalGroupMember -SID S-1-5-32-545 -Member probe -ErrorAction SilentlyContinue
$inner = @'
$me=[Security.Principal.WindowsIdentity]::GetCurrent().Name
"user $me admin=$(([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole('Administrators'))"
$x="<Task version=`"1.2`" xmlns=`"http://schemas.microsoft.com/windows/2004/02/mit/task`"><Triggers><LogonTrigger><Enabled>true</Enabled><UserId>$me</UserId></LogonTrigger></Triggers><Principals><Principal id=`"Author`"><UserId>$me</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals><Settings><Hidden>true</Hidden></Settings><Actions Context=`"Author`"><Exec><Command>C:\Windows\System32\cmd.exe</Command></Exec></Actions></Task>"
$f="C:\Users\Public\t.xml"; [IO.File]::WriteAllText($f,$x,[Text.Encoding]::Unicode)
schtasks.exe /Create /F /TN probe-task /XML $f
try { Set-ScheduledTask -TaskName probe-task -Action (New-ScheduledTaskAction -Execute C:\Windows\System32\wscript.exe -Argument '//B //Nologo "x y"') | Out-Null; "SET OK: " + @((Get-ScheduledTask probe-task).Actions)[0].Arguments } catch { "SET FAILED: $_" }
'@
[IO.File]::WriteAllText('C:\Users\Public\i.ps1',$inner)
Start-Process powershell.exe -Credential (New-Object pscredential('probe',$pw)) -WorkingDirectory C:\Users\Public -ArgumentList '-NoProfile -ExecutionPolicy Bypass -Command "& C:\Users\Public\i.ps1 *> C:\Users\Public\o.txt"' -Wait
Get-Content C:\Users\Public\o.txt
