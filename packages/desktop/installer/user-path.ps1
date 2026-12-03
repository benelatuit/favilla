# Puts a folder on the user's Path or takes it off: user-path.ps1 add|remove <folder>. The installer runs it for the
# favilla and fav commands (installer.nsh). The value is edited as it is stored, %VARIABLES% unexpanded and whatever
# its length, and every other entry stays exactly as it was.
param(
  [Parameter(Mandatory)][ValidateSet('add', 'remove')][string]$Action,
  [Parameter(Mandatory)][string]$Dir,
  [switch]$Notify
)
$ErrorActionPreference = 'Stop'
$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
try {
  $old = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
  $normalize = { param($entry) $entry.Trim().Trim('"').Replace('/', '\').TrimEnd('\') }
  $want = & $normalize $Dir
  $ours = { param($entry) (& $normalize $entry) -eq $want }
  $entries = @($old -split ';')
  if ($Action -eq 'add') {
    $list = [Collections.Generic.List[string]]::new()
    $at = -1
    foreach ($entry in $entries) {
      if (& $ours $entry) {
        if ($at -lt 0) { $at = $list.Count }
        continue
      }
      if ($at -lt 0 -and (& $normalize $entry) -match '(?:\\AppData\\Roaming|^%APPDATA%)\\npm$|\\pnpm$|^%PNPM_HOME%$') { $at = $list.Count }
      if ($old) { $list.Add($entry) }
    }
    if ($at -lt 0) {
      $at = $list.Count
      if ($at -gt 0 -and $list[$at - 1] -eq '') { $at-- }
    }
    $list.Insert($at, $Dir)
    $new = $list -join ';'
    if ($new -eq $old) { return }
  } else {
    $new = @($entries | Where-Object { -not (& $ours $_) }) -join ';'
    if ($new -eq $old) { return }
  }
  if ($new) { $key.SetValue('Path', $new, [Microsoft.Win32.RegistryValueKind]::ExpandString) }
  else { $key.DeleteValue('Path', $false) }
} finally {
  $key.Close()
}
# The installer broadcasts itself. On startup, tell Explorer only if we actually repaired Path.
if ($Notify) {
  Add-Type -Namespace Favilla -Name EnvironmentChange -MemberDefinition @'
    [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
    public static extern System.IntPtr SendMessageTimeout(System.IntPtr hwnd, uint msg, System.UIntPtr wParam, string lParam, uint flags, uint timeout, out System.UIntPtr result);
'@
  $result = [UIntPtr]::Zero
  [void][Favilla.EnvironmentChange]::SendMessageTimeout([IntPtr]0xffff, 0x1a, [UIntPtr]::Zero, 'Environment', 2, 500, [ref]$result)
}
