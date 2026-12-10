; =====================================================================
;  DiskCleaner 安装包脚本（Inno Setup 6）
;  构建：powershell -File installer\build-installer.ps1
; =====================================================================

#define AppName "DiskCleaner 磁盘清理"
#define AppShort "DiskCleaner"
#define AppVersion "1.0.0"
#define AppExe "DiskCleaner.exe"

[Setup]
AppId={{8C4A0B42-6F3D-4E52-9A21-5B7E0C1D3F84}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher=DiskCleaner
VersionInfoVersion={#AppVersion}
VersionInfoDescription={#AppName} 安装程序
VersionInfoProductName={#AppShort}

; 装到当前用户目录，安装过程不弹 UAC；程序需要管理员权限时由界面里的按钮自行提权。
; 想改装到 Program Files 的人可以用： setup.exe /ALLUSERS
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=commandline
DefaultDirName={code:GetDefaultInstallPath}
DefaultGroupName={#AppName}
AllowNoIcons=yes
DisableProgramGroupPage=yes

; Win10 1809 是程序的实际下限，和源码里的启动检查保持一致
MinVersion=10.0.17763

OutputDir=..\dist
OutputBaseFilename=DiskCleaner-{#AppVersion}-setup
SetupIconFile=app.ico
UninstallDisplayIcon={app}\{#AppExe}
UninstallDisplayName={#AppName}

Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern

; 免费声明放在许可页，必须点「同意」才能继续
LicenseFile=LICENSE.zh-CN.txt

[Languages]
Name: "chinesesimp"; MessagesFile: "ChineseSimplified.isl"
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "创建桌面快捷方式"; GroupDescription: "附加任务："; Flags: checkedonce

[Files]
Source: "..\bin\{#AppExe}"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\bin\ui\*"; DestDir: "{app}\ui"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\bin\rules\*"; DestDir: "{app}\rules"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\LICENSE"; DestDir: "{app}"; Flags: ignoreversion
Source: "LICENSE.zh-CN.txt"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\README.md"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\README.zh-CN.md"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{group}\{#AppName}"; Filename: "{app}\{#AppExe}"; IconFilename: "{app}\{#AppExe}"; Comment: "免费开源的 C 盘清理工具"
Name: "{group}\卸载 {#AppName}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#AppExe}"; IconFilename: "{app}\{#AppExe}"; Tasks: desktopicon; Comment: "免费开源的 C 盘清理工具"

[Run]
Filename: "{app}\{#AppExe}"; Description: "立即运行 {#AppName}"; Flags: nowait postinstall skipifsilent

[UninstallRun]
Filename: "{app}\{#AppExe}"; Parameters: "--shutdown"; Flags: runhidden waituntilterminated skipifdoesntexist; RunOnceId: "StopRunningApp"

[Code]
const
  DRIVE_FIXED = 3;

function GetDriveTypeW(lpRootPathName: String): Cardinal;
  external 'GetDriveTypeW@kernel32.dll stdcall';

{ 默认装到 D 盘：这个工具本来就是来清理 C 盘的，
  再往 C 盘上装一份只会自相矛盾。
  没有 D 盘时退到任意非 C 固定盘，全无则退回用户目录。 }
function GetDefaultInstallPath(Param: String): String;
var
  Root: String;
  Free, Total: Int64;
  Letter: Integer;
begin
  Root := 'D:\';
  if (GetDriveTypeW(Root) = DRIVE_FIXED) and GetSpaceOnDisk64(Root, Free, Total) and (Free > 200 * 1024 * 1024) then
  begin
    Result := 'D:\DiskCleaner';
    Exit;
  end;

  for Letter := Ord('E') to Ord('Z') do
  begin
    Root := Chr(Letter) + ':\';
    if (GetDriveTypeW(Root) = DRIVE_FIXED) and GetSpaceOnDisk64(Root, Free, Total) and (Free > 200 * 1024 * 1024) then
    begin
      Result := Root + 'DiskCleaner';
      Exit;
    end;
  end;

  Result := ExpandConstant('{localappdata}\Programs\DiskCleaner');
end;

{ 在进入安装前先真的写一个文件试试。
  非管理员装到 Program Files 下会失败，与其让用户看到「错误 5：拒绝访问」，
  不如直接说清楚该怎么办。 }
function NextButtonClick(CurPageID: Integer): Boolean;
var
  Dir, TestFile: String;
  Msg: String;
begin
  Result := True;
  if CurPageID <> wpSelectDir then Exit;

  Dir := WizardForm.DirEdit.Text;
  if Dir = '' then Exit;

  if not DirExists(Dir) then
  begin
    if not ForceDirectories(Dir) then
    begin
      Msg := '无法创建目录：' + #13#10 + Dir + #13#10 + #13#10 +
             '可能原因：这个位置需要管理员权限，或者磁盘已满、路径不可写。' + #13#10 + #13#10 +
             '建议换一个路径，例如 D:\DiskCleaner。';
      MsgBox(Msg, mbError, MB_OK);
      Result := False;
      Exit;
    end;
  end;

  TestFile := AddBackslash(Dir) + '.diskcleaner-write-test.tmp';
  if not SaveStringToFile(TestFile, 'x', False) then
  begin
    Msg := '这个位置当前用户没有写入权限：' + #13#10 + Dir + #13#10 + #13#10 +
           'Program Files 一类的目录需要管理员权限。你可以：' + #13#10 +
           '  · 换成本安装包默认的 D:\DiskCleaner；或者' + #13#10 +
           '  · 关闭安装程序，右键选择「以管理员身份运行」后再装到这里。';
    MsgBox(Msg, mbError, MB_OK);
    Result := False;
    Exit;
  end;
  DeleteFile(TestFile);
end;
