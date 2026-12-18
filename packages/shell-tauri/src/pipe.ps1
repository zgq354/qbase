$ErrorActionPreference = 'Stop'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
function Assert-Private($acl) {
  if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin @($sid.Value,'S-1-5-32-544')) {throw 'owner'}
  $rules = @($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) | Where-Object AccessControlType -eq Allow)
  if ($rules.Count -ne 1 -or $rules[0].IdentityReference -ne $sid) {throw 'acl'}
}
if ($env:QBASE_RECORD) {
  Assert-Private ([IO.File]::GetAccessControl($env:QBASE_RECORD))
  [Console]::Write([IO.File]::ReadAllText($env:QBASE_RECORD))
} else {
  $pipe = [IO.Pipes.NamedPipeClientStream]::new('.', $env:QBASE_PIPE, [IO.Pipes.PipeAccessRights]'ReadData,WriteData,ReadPermissions', [IO.Pipes.PipeOptions]::None, [Security.Principal.TokenImpersonationLevel]::Identification, [IO.HandleInheritability]::None)
  $pipe.Connect(1500)
  Assert-Private ($pipe.GetAccessControl())
  $bytes = [Text.Encoding]::UTF8.GetBytes([Console]::ReadLine() + "`n")
  $pipe.Write($bytes,0,$bytes.Length)
  [Console]::Write([IO.StreamReader]::new($pipe).ReadLine())
}
