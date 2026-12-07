; Builds the Windows installer. Run installer\build.ps1 rather than compiling this by hand.
#define AppName "Leechio"
#define AppVer "0.1.2"

[Setup]
AppId={{7C1F4B2E-5A3D-4E8B-9F61-2D0B7A4C8E13}
AppName={#AppName}
AppVersion={#AppVer}
DefaultDirName={localappdata}\Leechio
DisableProgramGroupPage=yes
DisableDirPage=auto
PrivilegesRequired=lowest
OutputDir=..\dist
OutputBaseFilename=Leechio-Setup
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
UninstallDisplayName={#AppName}
CloseApplications=no

[Files]
Source: "{#Stage}\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion

[Tasks]
Name: autostart; Description: "Start automatically when I log in to Windows"; Flags: unchecked

[Icons]
Name: "{autoprograms}\Leechio"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\launch.vbs"""; WorkingDir: "{app}"
Name: "{autoprograms}\Stop Leechio"; Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoProfile -WindowStyle Hidden -Command ""foreach($p in 7000,7100){{Get-NetTCPConnection -LocalPort $p -State Listen -EA 0|ForEach-Object{{Stop-Process -Id $_.OwningProcess -Force}}"""; Flags: runminimized

[Run]
Filename: "{app}\runtime\node\node.exe"; Parameters: "-e ""require('./src/autostart').set(true)"""; WorkingDir: "{app}"; Flags: runhidden; Tasks: autostart
Filename: "{sys}\wscript.exe"; Parameters: """{app}\launch.vbs"""; WorkingDir: "{app}"; Description: "Start Leechio now"; Flags: postinstall nowait skipifsilent

[UninstallRun]
Filename: "{app}\runtime\node\node.exe"; Parameters: "-e ""require('./src/autostart').set(false)"""; WorkingDir: "{app}"; Flags: runhidden waituntilterminated; RunOnceId: "AutostartOff"
Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoProfile -WindowStyle Hidden -Command ""foreach($p in 7000,7100){{Get-NetTCPConnection -LocalPort $p -State Listen -EA 0|ForEach-Object{{Stop-Process -Id $_.OwningProcess -Force}}; Start-Sleep 2"""; Flags: runhidden waituntilterminated; RunOnceId: "StopServer"

[UninstallDelete]
Type: filesandordirs; Name: "{app}\runtime"
Type: filesandordirs; Name: "{app}\src"
Type: filesandordirs; Name: "{app}\web"
Type: filesandordirs; Name: "{app}\engine\__pycache__"

[Code]
// A running copy holds node.exe and python.exe open, so an upgrade has to stop it before copying files.
// Only processes started from the install folder are touched.
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Runtime: String;
  ResultCode: Integer;
begin
  Runtime := ExpandConstant('{app}\runtime\');
  StringChangeEx(Runtime, '''', '''''', True);   // the folder name goes inside a quoted PowerShell string
  Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'),
    '-NoProfile -Command "$running = Get-Process node,python -ErrorAction SilentlyContinue | ' +
    'Where-Object { $_.Path -and $_.Path.StartsWith(''' + Runtime + ''', ''OrdinalIgnoreCase'') }; ' +
    'if ($running) { $running | Stop-Process -Force; $running | Wait-Process -Timeout 10 -ErrorAction SilentlyContinue }"',
    '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Result := '';
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usPostUninstall then
  begin
    if DirExists(ExpandConstant('{app}\data')) or DirExists(ExpandConstant('{app}\engine\downloads')) then
      if SuppressibleMsgBox('Also delete your saved login settings and the video data downloaded so far?' + #13#10 + 'Choose No to keep them.', mbConfirmation, MB_YESNO, IDNO) = IDYES then
        DelTree(ExpandConstant('{app}'), True, True, True);
    RemoveDir(ExpandConstant('{app}\engine'));
    RemoveDir(ExpandConstant('{app}'));
  end;
end;
