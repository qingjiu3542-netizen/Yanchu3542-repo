# FlankPane for jinsb（插件源版 v0.3.0）

FlankPane 浮窗从 iOS 16 RootHide（432）移植到 iOS 27 jinsb：**插件源形式**，未修改的 jinsb 就能装，不用 fork、不用重新编译 jinsb。行为和默认值按原生版 `FPPreferencesDefaults.h` / `FPSidebarPolicy.h`。

## 这一版有什么

- 右侧触发条（默认 76×12，右下角，可调位置/长/厚）左滑或点按滑出侧栏：固定应用（设置里填 Bundle ID）或最近使用（默认 6 个，最多 8 个），透明度默认 0.4，点应用开窗
- 9:16 竖窗（比例可调）；场景 frame 改成窗比例让应用重排版，不拉伸
- 拖标题栏移动、拖右下角缩放、✕ 关闭、— 最小化（侧栏里带 ● 的就是最小化的，点它恢复）
- 窗口位置/大小按应用记忆；关窗恢复场景全屏 frame
- 键盘：原生场景视图控制器 + 前台 handle 列表（MilkyWay 的做法）
- 长按桌面图标「用浮窗打开」、设置里填 Bundle ID 开窗，两种模式都能用

## 前提：常驻模式

触发条、侧栏、拖动缩放、最小化、键盘都需要脚本常驻在 SpringBoard：jinsb Log 页签齿轮里「Stay without jinsb」保持开启（默认开），注入后日志应显示 `resident:`。如果显示 `NOT resident`，插件自动降级为长按/设置开窗关窗，不会一滑就注销，但上面那些功能不可用。

## 还没有的

通知横幅下拉开窗（暂不接管，走系统原生，避免弄坏通知）、真双窗/多窗（单窗 + 最小化切换）、相机交接（要注入 mediaserverd，jinsb 够不着）、Crane（未越狱没有）、其他应用内的键盘助手。

## 怎么装

在 jinsb 的 Sources 页签添加插件源地址，安装「FlankPane 浮窗」，回到 Tweaks 页签开启并 Inject。`source/` 是源码，`public/` 是打包好的插件源目录（`repo.json` + `packages/`），打包格式为 jinsb `tools/make_source.py` 的输出格式。
