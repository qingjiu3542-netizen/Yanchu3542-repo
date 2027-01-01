# FlankPane for jinsb（插件源版 v0.1.0）

FlankPane 浮窗从 iOS 16 RootHide 移植到 iOS 27 jinsb 的第一版：**插件源形式**，未修改的 jinsb 就能装，不用 fork、不用重新编译 jinsb。

## 这一版有什么

- 长按桌面图标，菜单里多一项「用浮窗打开」，应用开在悬浮窗里
- 也可以在插件设置里填 Bundle ID，打开开关开窗
- 拖标题栏移动，拖右下角缩放，点 ✕ 关闭（需要 jinsb 设置里「Stay without jinsb」保持开启，默认开）
- 浮窗宽度可在设置里调（屏幕 40%–95%）
- 单窗；场景保活靠定时器 + FBScene 前台设置 hook

## 还没有的（后续版本）

通知横幅下拉开窗、双窗/多窗、侧栏、键盘适配、相机交接（要注入 mediaserverd，jinsb 够不着）、Crane（未越狱没有）、窗口位置记忆、横屏播放处理。

## 怎么装

`public/` 是已经打包好的插件源目录（`repo.json` + `packages/`），把它放到任意静态托管（GitHub Pages 就行），然后在 jinsb 的 Sources 页签添加那个地址，安装「FlankPane 浮窗」，回到 Tweaks 页签开启并 Inject。

`source/` 是插件源的源码目录（`source.json` + `tweaks/FlankPane/{package.json,tweak.js}`），改完之后重新打包 `public/` 即可；打包格式就是 jinsb 仓库 `tools/make_source.py` 的输出格式。

## 真机测试时看什么

这是第一版，没有在 iOS 27 真机上跑过。装上后如果开窗失败，看 jinsb 的 Log 页签，脚本每一步都有日志，关键几行：

- `FlankPane 0.1.0 loaded ... (resident: drag/resize on)` — resident 模式正常；如果是 `not resident`，拖动/缩放/关闭按钮不可用，只能在设置里关窗
- `scene for <bundleId> not found; allScenes has N ...` — 场景查找没命中，把这行发回来，里面有当时所有场景的 identifier，据此改查找策略
- `scene layers: N` — N 为 0 说明场景图层还没建好，可能要等更久或手动建 host view
- `window open for <bundleId>` — 开窗流程走完；如果这行有了但画面是黑的/不动，是场景前台保活的问题

把 Log 发回来，我按日志改下一版。
