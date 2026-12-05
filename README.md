# dsh-wallpaper-engine

把 Wallpaper Engine 的壁纸铺到 DeepSeek Harness 网页客户端背后。

## 功能

- **视频壁纸**：直接用创意工坊的 mp4；超过 40MB 会在后台转码成 20 秒循环，之后秒开。
- **网页壁纸**：iframe 里运行，读它自己声明的参数（缩放、位置、清晰度、帧率、动画开关），拖动即时生效。
- **欣赏模式**：隐藏整个界面，壁纸铺满；← → 换图、R 随机、Esc 退出，此时鼠标事件交给壁纸。
- **像素字体**：可套 Ark Pixel 之类的像素字体。

## 安装

1. 到 Release 下载 zip 解压
2. 右键 `install.ps1` → **使用 PowerShell 运行**
3. 重启 DSH，右下角出现「壁纸」按钮

壁纸库会自动从 Steam 里找。需要 Wallpaper Engine（Steam，创意工坊 431960）；ffmpeg 可选，没有它就只能直接播 40MB 以内的壁纸。

## 限制

- 只有 Windows 能读壁纸引擎的库。
- **不支持场景（scene）壁纸**：那是壁纸引擎的私有格式，浏览器解不了，作者给的预览图只有 192~1024 的方块缩略图，放大必糊，所以默认不显示。真想要可以把配置里的 `sceneEnabled` 改成 true，只当静态图看。
- WebGL 被禁用时网页壁纸会黑屏。
