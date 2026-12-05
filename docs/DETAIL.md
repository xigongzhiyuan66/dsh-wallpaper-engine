# 壁纸引擎背景

把 Wallpaper Engine 的壁纸铺在 DSH 网页客户端背后，右下角「壁纸」按钮管理。

## 功能

- **视频壁纸**：直接用创意工坊里的 mp4；超过 40MB 的会在后台转码成一段 20 秒循环，之后秒开。
- **网页壁纸**：在 iframe 里运行，能读它自己声明的参数（缩放、位置、清晰度、帧率、动画开关），拖动即时生效。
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
- sceneEnabled：场景壁纸开关，默认 false

## 已知限制

- 只有 Windows 能读壁纸引擎的库。
- **不支持场景壁纸**：场景是壁纸引擎的私有格式（scene.pkg），浏览器无法渲染，作者只提供 192~1024 的方形缩略图，铺到 1080p 上必然模糊。打开 sceneEnabled 也只是显示那张缩略图。
- WebGL 被禁用时网页壁纸会黑屏（Pixi 起不来）。
