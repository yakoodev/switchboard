' Запустить run.cmd без окна (для Планировщика и автоподъёма из tg-скриптов).
Set sh = CreateObject("WScript.Shell")
dir = Left(WScript.ScriptFullName, InStrRev(WScript.ScriptFullName, "\"))
sh.Run "cmd /c """ & dir & "run.cmd""", 0, False
