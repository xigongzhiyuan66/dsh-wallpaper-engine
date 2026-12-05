# 壁纸引擎背景

把 Wallpaper Engine 的壁纸铺在 DSH 网页客户端背后，右下角「壁纸」按钮管理。

## 功能

- **视频壁纸**：直接用创意工坊里的 mp4；超过 40MB 的会在后台转码成一段 20 秒循环，之后秒开。
- **网页壁纸**：在 iframe 里运行，能读它自己声明的参数（缩放、位置、清晰度、帧率、动画开关），拖动即时生效。
- **场景壁纸**：壁纸引擎的场景格式浏览器解不了，只能拿作者的预览图，模糊底 + 原图居中显示。
- **欣赏模式**：隐藏整个界面，壁纸铺满，← → 换图、R 随机、Esc 退出；此时鼠标事件交给壁纸，网页壁纸的按钮能直接点。
- **像素字体**：把 Ark Pixel 之类的像素字体套到界面上。

## 依赖

- Wallpaper Engine（Steam，创意工坊 id 431960）。路径自动从 Steam 库文件里找，找不到就在配置里写 wallpaperRoots。
- ffmpeg（可选）。PATH 里没有也行，只是超过 40MB 的壁纸需要先自己压一下。

## 配置

首次启动会在 DSH 配置目录写一份 wallpaper-engine.json，改完刷新页面即生效：

- wallpaperRoots：壁纸库目录，留空则自动探测
- ffmpegPath：ffmpeg 位置，留空则用 PATH 里的
- maxSourceMB：不转码直接播放的体积上限（默认 40）
- scrimTop / scrimBottom / panel / sidebar：界面透出程度

## 已知限制

- 只有 Windows 能读壁纸引擎的库。
- WebGL 被禁用时网页壁纸会黑屏（Pixi 起不来）。
- 场景壁纸最后只能是作者给的缩略图，糊是素材问题。
