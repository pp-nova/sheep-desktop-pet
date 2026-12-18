# 只结束本桌宠的 electron 进程，不影响其他 Electron 应用（如 WorkBuddy）。
# 用纯英文标识匹配避免中文编码问题：
#   - 主进程命令行含项目目录（用时间戳文件夹名 2026-12-07-18-55-02 这一英文片段）
#   - 子进程命令行含 user-data-dir 里的 desktop-pet
$procs = Get-CimInstance Win32_Process -Filter "Name = 'electron.exe'" | Where-Object {
    $_.CommandLine -like '*desktop-pet*' -or $_.CommandLine -like '*2026-12-07-18-55-02*'
}
foreach ($p in $procs) {
    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
}
Write-Output ("Stopped " + @($procs).Count + " pet process(es).")
