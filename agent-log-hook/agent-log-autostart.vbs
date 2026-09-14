' Agent 请求日志 - 开机自启（可选，把此文件快捷方式放进 shell:startup）
' 幂等拉起日志服务(已在运行则自动退出)，等服务就绪后用默认浏览器打开页面
' node 路径自动探测(where node / 常见安装位置)，不写死盘符
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
Set env = sh.Environment("Process")
URL = "http://127.0.0.1:14570"

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
server = scriptDir & "\agent-log-server.mjs"

nodeExe = ""
On Error Resume Next
Set ex = sh.Exec("cmd /c where node")
If Err.Number = 0 Then
  line = ex.StdOut.ReadLine()
  If Not IsNull(line) Then nodeExe = Trim(line)
End If
On Error GoTo 0
If nodeExe = "" Then
  candidates = Array(env("ProgramFiles") & "\nodejs\node.exe", env("ProgramFiles(x86)") & "\nodejs\node.exe", _
                     env("LOCALAPPDATA") & "\Programs\nodejs\node.exe", env("APPDATA") & "\nvm\node.exe", _
                     "E:\nodejs\node.exe", "C:\nodejs\node.exe", "D:\nodejs\node.exe")
  For Each c In candidates
    If c <> "" And fso.FileExists(c) Then nodeExe = c : Exit For
  Next
End If
If nodeExe = "" Then WScript.Quit 1

' 1. 后台启动服务(无窗口)；若端口已被占用，服务自身会静默退出
sh.CurrentDirectory = scriptDir
sh.Run """" & nodeExe & """ """ & server & """", 0, False

' 2. 等服务就绪(最多轮询 10 次 x 500ms)
Set http = CreateObject("MSXML2.XMLHTTP")
ready = False
For i = 1 To 10
  WScript.Sleep 500
  On Error Resume Next
  http.Open "GET", URL & "/api/ping", False
  http.Send
  If Err.Number = 0 And http.Status = 200 Then ready = True : Exit For
  On Error GoTo 0
Next

' 3. 打开浏览器(无论服务是否就绪都打开，页面自身有重连逻辑)
sh.Run "cmd /c start """" " & URL, 0, False
