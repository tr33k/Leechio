' Starts the addon in the background (no window) and opens the page in the browser.
' "launch.vbs quiet" starts it without opening a page (used for start-with-Windows).
Set sh = CreateObject("Wscript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
app = fso.GetParentFolderName(WScript.ScriptFullName)

running = False
On Error Resume Next
Set http = CreateObject("MSXML2.ServerXMLHTTP")
http.setTimeouts 500, 500, 500, 1000
http.Open "GET", "http://127.0.0.1:7000/engine-status", False
http.Send
If Err.Number = 0 Then running = True
On Error GoTo 0

If Not running Then
  sh.CurrentDirectory = app
  sh.Run """" & app & "\runtime\node\node.exe"" src\index.js", 0, False
  WScript.Sleep 2500
End If

If WScript.Arguments.Count = 0 Then
  page = "/configure"
  If fso.FileExists(app & "\data\users.json") Then
    If fso.GetFile(app & "\data\users.json").Size > 5 Then page = "/status"
  End If
  sh.Run "http://127.0.0.1:7000" & page
End If
