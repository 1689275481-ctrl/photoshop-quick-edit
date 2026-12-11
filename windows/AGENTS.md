# 快捷改图 · Windows 智能体安装指南

本指南随 0.1.23 分享包发布。目标是在收件人的 Photoshop 里打开「快捷改图」，并在测试文档上创建绿色选框。这个检查免费，无需 API Key。

## 1. 找到正确的安装包

从源码仓库阅读本指南时，先到 Releases 下载 Windows 分享 ZIP。完整解压用户指定的分享 ZIP，到解压目录中找到与本文件同级的 `快捷改图_0.1.23.ccx`。用该目录作为下面命令的工作目录。如果只收到了指南，请向用户索取完整分享包。以下命令适用于 Windows PowerShell 5.1 或更新版本。

```powershell
$ccx = Get-Item -LiteralPath '.\快捷改图_0.1.23.ccx' -ErrorAction Stop
$expected = '844BA0BEBC408EA49A79B99DE269592F31C3A8D150DF4E19923617E5886DAD41'
$sha = [System.Security.Cryptography.SHA256]::Create()
$stream = $ccx.OpenRead()
try {
    $actual = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '')
} finally {
    $stream.Dispose()
    $sha.Dispose()
}
if ($actual -ne $expected) {
    throw "CCX 校验失败。实际 SHA-256 为 $actual。请重新取得 0.1.23 完整分享包。"
}
"已匹配 0.1.23 安装文件：$($ccx.FullName)"
Get-Process -Name Photoshop -ErrorAction SilentlyContinue |
    Select-Object Id, ProductVersion, Path
```

这版插件要求 **Photoshop 桌面版 27.0.0 或更高**，已在 Windows 版 27.0 实测。若查不到运行中的进程，可打开用户实际使用的 PS，通过「帮助 → 关于 Photoshop」核对版本。多版本共存时，记下要使用的那一版，在同一版里验收。如果是 macOS，请说明本分享包的实测范围是 Windows，其中的剪贴板助手也仅适用于 Windows。

## 2. 通过 Adobe 安装 CCX

1. 如果目标 PS 已打开，先到「增效工具 → 快捷改图」查看面板是否已在。Adobe 插件管理界面若能确认已装版本为 0.1.23，可直接做第 3 节验收。如果只能看到同名面板，现有版本仍待核实。
2. 双击校验过的 CCX，或在解压目录运行 `Start-Process -FilePath (Resolve-Path -LiteralPath '.\快捷改图_0.1.23.ccx').Path`。观察 Adobe 安装器的结果。启动命令返回只说明 Windows 已处理打开请求。登录或系统确认由用户在 Adobe 或系统窗口中完成。
3. 若 Windows 提示「选择打开方式」，检查是否已有 Adobe Creative Cloud 桌面应用，打开后再试。缺少安装器时，告知用户这是当前缺少的组件，可从 Adobe 官方渠道安装。若设备由公司管理并提示策略限制，保留原始报错交给 IT。
4. 安装器报告成功后，在目标 PS 的「增效工具」中打开面板。菜单未刷新时，让用户先保存工作，再正常重开 PS。若重开后仍没有，记录目标 PS 版本及 Adobe 插件管理界面显示的插件版本、安装结果或错误码。

**已有开发环境时的备选方式。** 若收件人已使用 Adobe UXP Developer Tool（UDT）并已在 PS 启用开发者模式，可以把校验过的 CCX 作为 ZIP 解压到一个新的、长期保留的文件夹，在 UDT 中用「Add Plugin」选择根目录的 `manifest.json`，再点「Load」。核对插件 ID 为 `com.kuaijiegaitu.photoshop`，版本为 `0.1.23`。向用户说明这是开发加载，重开 PS 后可能需要再次 Load。普通 CCX 安装无需 UDT。

## 3. 在 Photoshop 里验收

1. 从「增效工具 → 快捷改图」打开面板，点击齿轮，确认设置能打开，再点「取消」返回。
2. 新建一份空白 RGB 测试文档。在面板底部打开比例选择，点击「1:1」，确认画布中出现半透明绿色正方形。用测试文档即可，保留用户当前工程。
3. 如果智能体看不到 Photoshop 界面，把尚未看到的现象合并成一次确认，例如「在测试文档里打开快捷改图，点比例里的 1:1，画布上能看到绿色方块吗？」只对实际观察到或用户确认的项目报成功。
4. 告知用户安装方式、目标 PS 版本、最后通过的检查，以及还待确认的项目。示例：「Windows，PS 27.0，Adobe 已安装 0.1.23。面板和设置均能打开，1:1 绿框已出现。真实生图未测试。」

## 4. 按需验证附加功能

- **真实生图**会使用中转站额度。若用户要求测试，由用户在齿轮设置里填写自己的 Key，无需把 Key 发到聊天。按服务商文档填写 HTTPS 地址，选择账号可用的模型和分辨率，用测试文档和 x1 生成。图层中出现对齐选框的智能对象才算生成与回贴都成功。如果能创建绿框但生成失败，获取队列的错误文字，依次检查接口地址、模型 ID、接口类型及账号额度。
- **截图粘贴**可单独验证。若截图后点击面板的「粘贴」没有缩略图，可从解压目录运行 `启动剪贴板支持.cmd`，保持它和 `clipboard-bridge.ps1` 同目录。检查服务时用下面的只读请求；HTTP 204 且响应头值为 1 代表助手已就绪。最后由用户用一张测试截图验证缩略图是否出现。也可直接用面板的「+」从文件添加参考图。

```powershell
$health = Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 -Uri 'http://127.0.0.1:17843/health'
$health.StatusCode
$health.Headers['X-Quick-Edit-Bridge']
```
