# ContinuousAgent Windows 启动器

`ContinuousAgent.exe`（项目根，59,392 B）是一个 WinForms 单文件图形启动器：双击即用、不弹黑框、带 ContinuousAgent 图标，用来**启动 / 停止 / 打开**本机服务，并把 `start-windows.ps1` 的输出实时显示在窗口里。exe 内嵌清单为 `requireAdministrator` —— **启动时自动请求管理员权限**（Windows 会弹一次 UAC 确认框，点「是」即可以管理员身份运行）。

它只是脚本的可视化外壳 —— **`start-windows.ps1` 一行未改**，命令行用法照旧。

## 快速开始

1. 双击项目根目录的 `ContinuousAgent.exe`，在 UAC 确认框点「是」（内嵌清单是 `requireAdministrator`，自动请求管理员权限）
2. 端口框默认 `7800`（与网页界面一致），点「启动服务」
3. 状态从「◐ 启动中…」变成「● 运行中」后，点「打开界面」进浏览器

窗口客户区 660×540；勾选「启动后自动打开界面」则服务就绪时自动打开浏览器。

## 界面与状态语义

| 状态标签 | 含义 | 「停止服务」 |
| --- | --- | --- |
| ● 运行中 | 端口在监听，且服务是**本启动器**起的 | 可用 |
| ● 运行中（外部进程） | 端口被别的进程占着（例如你之前用命令行起过服务） | 禁用 |
| ◐ 启动中… | 脚本正在跑（环境检测 → `npm run build` → 启动） | 可用 |
| ○ 已停止 | 端口未监听 | 禁用 |

按钮：**启动服务 / 打开界面 / 停止服务 / 打开目录**。日志区在下方，可选择、复制。

## 端口与「谁起的服务」（重要）

- 「自有」判定只看一件事：启动器握着的那个 PowerShell 进程是否还活着（`_svc != null && !_svc.HasExited`）。
- 端口框只决定两件事：传给脚本的 `-Port`，以及「打开界面」用的 URL。**它不决定停止时去杀谁。**
- 停止 = `taskkill /PID <该 PowerShell> /T /F`，只终结自己那棵进程树。实测：端口框显示 7800（外部服务占用）时点停止，7800 的进程与 `GET /api/state` 200 完全不受影响；没起过服务时点停止只写一行「未做任何操作」。
- 端口范围 1024–65535。

## 与 start-windows.ps1 的关系

启动器执行的就是这一条（隐藏窗口、脚本自己输出被捕获）：

```
powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -Command "& '<项目根>\start-windows.ps1' -NoOpen -Port <端口>"
```

- 脚本的 stdout/stderr 以 UTF-8 同时进窗口日志和 `launcher\logs\launcher-<yyyyMMdd-HHmmss>.log`（**每次点「启动服务」新建一份**，UTF-8 无 BOM）。
- 脚本负责环境检测、必要时构建、启动服务；启动器不重复这些逻辑。
- 关窗口时若服务在跑，会问「服务仍在运行，要停止它并退出吗？」：
  - 选 **是** = 停止服务并退出启动器；
  - 选 **否** = **最小化到系统托盘**，启动器不退出、服务继续在本机跑（双击托盘图标恢复窗口）；
  - 关弹框（Esc / 右上 ×）= 不关窗口。
- 服务未在运行时关窗口 = 直接退出，不弹框。
- 托盘右键菜单：`显示主窗口` / `打开界面` / `停止服务并退出` / `退出启动器（服务继续运行）`。注意 Windows 11 默认把新图标折叠进任务栏的「显示隐藏的图标」溢出区，点那里才能看到。

读日志（PowerShell）：`Get-Content -Encoding UTF8 launcher\logs\launcher-*.log | Select-Object -Last 40`

## 图标

- 源：`public/assets/logo.svg` → `node launcher/render-icons.mjs`（headless Chrome 渲染 7 档尺寸）→ `launcher/icons/icon-{16,24,32,48,64,128,256}.png` → 打包成 `launcher/app.ico`（PNG 内嵌式 ICO，38,458 B）。
- exe 用 csc `/win32icon:launcher\app.ico` 嵌入；构建脚本会用 `ExtractAssociatedIcon` 回读断言图标真的在 exe 里。
- 运行 `render-icons.mjs` 时会临时写 `icons/render.html`（交给 Chrome 加载的渲染页，可删）；Chrome 的临时 profile 走系统临时目录 `ca-launcher-icon-*`，不会留在项目里。

## 重新构建

```powershell
powershell -ExecutionPolicy Bypass -File launcher\build-launcher.ps1
```

产物输出到项目根 `ContinuousAgent.exe`（可用 `-Out <路径>` 改）。脚本带四项校验，任一不过就抛错：

1. exe 里能提取到图标（32×32）
2. PE 子系统 = **2**（GUI）—— 防止误编成控制台程序、双击弹黑框
2b. 内嵌清单的 `requestedExecutionLevel` 必须是 `requireAdministrator`（扫描到 `asInvoker` 直接抛错）
3. 打印 `app.ico` 帧清单与产物 SHA1，便于比对

依赖：系统自带的 .NET Framework 4.x `csc.exe`（`C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe`）。改图标先跑 `node launcher/render-icons.mjs`，再重新编译。

## 故障判别

| 现象 | 判断与处置 |
| --- | --- |
| 进程在，但完全没窗口 | 先查是否被挂起：`Get-Process ContinuousAgent \| % { $_.MainWindowHandle }` 为 0 且 `Threads.WaitReason` = `Suspended` → 僵尸实例，`taskkill /PID <pid> /F` 后重开（不是代码缺陷） |
| 状态显示「运行中（外部进程）」 | 目标端口已被占用（多半是之前命令行起的服务）。此时点「启动服务」只是打开界面，不会起第二份 |
| 弹「找不到 start-windows.ps1」 | 脚本被删除或移动了；启动器要求它与 exe 同在项目根 |
| 启动很久停在「启动中…」 | 首次启动要跑 `npm run build`（tsc×2），约 10–30 秒；看窗口日志最后几行是否在 `构建中…` |
| 日志中文乱码 | 用 `-Encoding UTF8` 读；文件本身是 UTF-8 无 BOM |
| 双击后弹出「用户账户控制」确认框 | 正常现象（清单 `requireAdministrator`）：点「是」后以管理员身份启动；点「否」则不会启动 |

## 实现要点（维护时看）

- 源码 `Launcher.cs`（约 20 KB，C# 5，只用 .NET Framework 自带的 WinForms/System.Drawing）：`RefreshStatus()` 每秒轮询一次端口 + `_svc.HasExited` 刷新状态机与按钮可用性。
- `launcher.manifest`：`requireAdministrator`（启动自动请求管理员权限；从非提升上下文以 `UseShellExecute=false` 启动会得到 Win32 740）、`dpiAwareness=permonitorv2`（高分屏不糊）、Common Controls v6（原生视觉样式）。
- 自动化点按钮（不开窗抢焦点）可用消息：`EnumChildWindows` 取控件句柄后 `SendMessage(hwnd, 0x00F5 /*BM_CLICK*/, 0, 0)`；改端口框优先走键盘输入——`WM_SETTEXT` 到 NumericUpDown 的 EDIT 不一定回写 `Value`。
- 限制：仅 Windows（依赖 .NET Framework 4.x）；托盘常驻只在「服务在跑时关闭窗口并选否」之后出现，其余情况关窗口即退出。

版本：v1.0.0
