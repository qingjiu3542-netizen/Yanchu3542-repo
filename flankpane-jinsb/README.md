# FlankPane for jinsb（插件源版 v0.3.7）

FlankPane 浮窗从 iOS 16 RootHide（432）移植到 iOS 27 jinsb：**插件源形式**，未修改的 jinsb 就能装，不用 fork、不用重新编译 jinsb。行为和默认值按原生版 `FPPreferencesDefaults.h` / `FPSidebarPolicy.h`。

## 这一版有什么

- 右侧触发条（默认 76×12，右下角，可调位置/长/厚）左滑或点按滑出侧栏：固定应用（设置里填 Bundle ID）或最近使用（默认 6 个，最多 8 个），透明度默认 0.4，点应用开窗
- 9:16 竖窗（比例可调）；场景 frame 改成窗比例让应用重排版，不拉伸
- 内容占满整个窗，顶部悬浮小药丸拖动移动、点开 — 最小化 / ✕ 关闭（侧栏里带 ● 的就是最小化的，点它恢复），拖右下角等比缩放
- 窗口位置/大小按应用记忆；关窗恢复场景全屏 frame
- 键盘：SBKeyboardFocusTarget 焦点锁（PullOver Pro 在旧版 jinsb 上验证过的路子），键盘缩放进浮窗贴底
- 长按桌面图标「用浮窗打开」、设置里填 Bundle ID 开窗，两种模式都能用

## 兼容旧版 jinsb

v0.3.2 起不依赖常驻模式：手势、presenter 场景托管和键盘锁都走 PullOver Pro 在 jinsb 2.1.1（pump 模式）上验证过的路子，新版常驻模式下同样全功能。注入后日志会写明 pump/resident 模式。

## 还没有的

通知横幅下拉开窗（暂不接管，走系统原生，避免弄坏通知）、真双窗/多窗（单窗 + 最小化切换）、相机交接（要注入 mediaserverd，jinsb 够不着）、Crane（未越狱没有）、其他应用内的键盘助手。

## 怎么装

在 jinsb 的 Sources 页签添加插件源地址，安装「FlankPane 浮窗」，回到 Tweaks 页签开启并 Inject。`source/` 是源码，`public/` 是打包好的插件源目录（`repo.json` + `packages/`），打包格式为 jinsb `tools/make_source.py` 的输出格式。
