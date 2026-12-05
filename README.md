# dsh-wallpaper-engine

把 Wallpaper Engine 的壁纸铺到 DeepSeek Harness 网页客户端背后。

> **装之前先看**：[支持情况说明](SUPPORT.md) —— 视频支持、网页基本支持、**场景不支持**，别装完才发现。

## 功能

- **视频壁纸**：直接用创意工坊的 mp4；超过 40MB 会在后台转码成 20 秒循环，之后秒开。
- **网页壁纸**：iframe 里运行，读它自己声明的参数（缩放、位置、清晰度、帧率、动画开关），拖动即时生效。
- **欣赏模式**：隐藏整个界面，壁纸铺满；← → 换图、R 随机、Esc 退出，此时鼠标事件交给壁纸。
- **像素字体**：可套 Ark Pixel 之类的像素字体。

## 安装

1. 点仓库右上角 **Code → Download ZIP** 下载解压（或者用 Release 里的包）
2. 右键 `install.ps1` → **使用 PowerShell 运行**
3. 重启 DSH，右下角出现「壁纸」按钮

壁纸库会自动从 Steam 里找。需要 Wallpaper Engine（Steam，创意工坊 431960）；ffmpeg 可选。

## 限制

- 只有 Windows 能读壁纸引擎的库。
- **场景（scene）壁纸不支持**：私有格式，浏览器渲染不了，作者只提供方形缩略图。详见 [SUPPORT.md](SUPPORT.md)。
- 网页壁纸的鼠标互动在普通模式下不可用（欣赏模式里可以点按钮）。
- WebGL 被禁用时网页壁纸会黑屏。
