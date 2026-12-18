' Launch the desktop pet as a detached process (no console attachment).
' Pure ASCII to avoid GBK/UTF-8 encoding problems in Windows Script Host.
Option Explicit

Dim fso, appDir, electron, cmd, WshShell

Set fso = CreateObject("Scripting.FileSystemObject")
appDir = fso.GetParentFolderName(WScript.ScriptFullName)
electron = appDir & "\node_modules\electron\dist\electron.exe"

If Not fso.FileExists(electron) Then
  WScript.Echo "ERROR: electron.exe not found. Run npm install first."
  WScript.Quit 1
End If

cmd = """" & electron & """ . --no-sandbox --disable-gpu"

Set WshShell = CreateObject("WScript.Shell")
WshShell.CurrentDirectory = appDir
' WindowStyle 0 = hidden, bWaitOnReturn False = do not wait => fully detached
WshShell.Run cmd, 0, False
WScript.Quit 0
