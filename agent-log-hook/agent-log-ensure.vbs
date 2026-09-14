' Agent 请求日志 - ensure 脚本 (由 SessionStart hook 调用)
' 服务未运行: 拉起服务 -> 等就绪；服务已运行: 什么都不做(不重复弹页面)
' node 路径自动探测(where node / 常见安装位置)，不写死盘符
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
Set env = sh.Environment("Process")
URL = "http://127.0.0.1:14570"

' 脚本自身所在目录 —— 服务/页面/vendor 都相对它定位(插件安装到哪都能跑)
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
server = scriptDir & "\agent-log-server.mjs"

Set http = CreateObject("MSXML2.XMLHTTP")
On Error Resume Next
http.Open "GET", URL & "/api/ping", False
http.Send
alive = (Err.Number = 0 And http.Status = 200)
On Error GoTo 0
If alive Then WScript.Quit 0

' 1. 探测 node.exe：先 where node(PATH)，再常见安装位置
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
If nodeExe = "" Then WScript.Quit 1   ' 找不到 node: 静默退出, 不打扰会话

' 直接执行 node.exe(绝对路径)，不经 cmd /c —— cmd 会剥引号导致命令损坏
' 若端口已被占用，服务自身会静默退出(EADDRINUSE 幂等)
sh.CurrentDirectory = scriptDir
sh.Run """" & nodeExe & """ """ & server & """", 0, False

' 2. 等服务就绪(最多 10 次 x 500ms)；不弹浏览器 —— 页面由 /agent-log 命令按需打开
For i = 1 To 10
  WScript.Sleep 500
  On Error Resume Next
  http.Open "GET", URL & "/api/ping", False
  http.Send
  If Err.Number = 0 And http.Status = 200 Then WScript.Quit 0
  On Error GoTo 0
Next
