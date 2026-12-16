' Run the scheduled Node process without a console and return its exit code.
If WScript.Arguments.Count <> 3 Then WScript.Quit 2
Set args = WScript.Arguments
If args(2) <> "pipeline" And args(2) <> "notifications" And args(2) <> "retries" Then WScript.Quit 2
command = """" & args(0) & """ """ & args(1) & """ " & args(2)
On Error Resume Next
result = CreateObject("WScript.Shell").Run(command, 0, True)
If Err.Number <> 0 Then WScript.Quit 1
WScript.Quit result
