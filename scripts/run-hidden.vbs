Option Explicit
Dim sh, args, cmd, i, a
Set sh = CreateObject("WScript.Shell")
Set args = WScript.Arguments
If args.Count = 0 Then WScript.Quit 0
If args.Count >= 2 And args(0) = "--cwd" Then
  sh.CurrentDirectory = args(1)
  i = 2
Else
  i = 0
End If
cmd = ""
Do While i < args.Count
  a = args(i)
  If InStr(a, " ") > 0 Or InStr(a, """") > 0 Then
    a = """" & Replace(a, """", """""") & """"
  End If
  If cmd <> "" Then cmd = cmd & " "
  cmd = cmd & a
  i = i + 1
Loop
sh.Run cmd, 0, False
