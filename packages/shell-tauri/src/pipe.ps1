$ErrorActionPreference = 'Stop'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
function Assert-Private($acl) {
  if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin @($sid.Value,'S-1-5-32-544')) {throw 'owner'}
  $rules = @($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) | Where-Object AccessControlType -eq Allow)
  if ($rules.Count -ne 1 -or $rules[0].IdentityReference -ne $sid) {throw 'acl'}
}
$out = [Console]::OpenStandardOutput()
if ($env:QBASE_RECORD) {
  Assert-Private ([IO.File]::GetAccessControl($env:QBASE_RECORD))
  $recordBytes = [IO.File]::ReadAllBytes($env:QBASE_RECORD)
  $out.Write($recordBytes, 0, $recordBytes.Length)
  $out.Flush()
} else {
  $pipe = [IO.Pipes.NamedPipeClientStream]::new('.', $env:QBASE_PIPE, [IO.Pipes.PipeAccessRights]'ReadData,WriteData,ReadPermissions', [IO.Pipes.PipeOptions]::None, [Security.Principal.TokenImpersonationLevel]::Identification, [IO.HandleInheritability]::None)
  $pipe.Connect(1500)
  Assert-Private ($pipe.GetAccessControl())
  $inReader = [IO.StreamReader]::new([Console]::OpenStandardInput(), [System.Text.Encoding]::UTF8)
  $reqLine = $inReader.ReadLine()
  if ($null -eq $reqLine) {throw 'eof'}
  $reqBytes = [System.Text.Encoding]::UTF8.GetBytes($reqLine + "`n")
  $pipe.Write($reqBytes, 0, $reqBytes.Length)
  $pipe.Flush()
  $pipeReader = [IO.StreamReader]::new($pipe, [System.Text.Encoding]::UTF8)
  $line = $pipeReader.ReadLine()
  if ($null -eq $line) {throw 'eof'}
  $outBytes = [System.Text.Encoding]::UTF8.GetBytes($line)
  $out.Write($outBytes, 0, $outBytes.Length)
  $out.Flush()
}
