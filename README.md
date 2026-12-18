# dsh-pua — Phone Use Agent

在连接手机的电脑上运行 Harness。这个插件让模型看图后通过本机的 ADB 操作安卓设备。

手机需要开启 USB 调试并授权电脑。在 Harness 的「添加插件」中粘贴插件仓库的本地绝对路径，点击「安装」。

运行 Harness 的电脑需安装 Android SDK Platform-Tools，并确保 `adb version` 可以执行。若未找到 ADB，插件加载时会在 Harness 日志中给出安装和配置提示，调用手机工具时也会返回相应的错误信息。

选择能接收图片的模型，然后在会话里试「截取手机屏幕，告诉我当前页面。先别点击。」通过界面安装时，插件会选择唯一一台 ADB 已授权的设备。

开发时，在插件仓库根目录执行以下命令，用独立端口临时加载插件：

```bash
plugin_dir="$PWD"
cd /path/to/deepseek-harness
pnpm dsh web --patch "$plugin_dir/cordis.patch.yml" --port 3081
```

将 `/path/to/deepseek-harness` 换成你的 Harness 源码目录，并在运行命令前将 `cordis.patch.yml` 中的 `name` 更新为当前 `index.mjs` 的绝对路径。需要绑定其中一台设备时，可为 `android-phone` 的 `config` 设置 `serial`。若 `adb` 不在 Harness 进程的 PATH 里，同样可设置 `adb: /usr/bin/adb`。

- `phone_screenshot` 返回图片、原始屏幕尺寸、发给模型的预览尺寸和截图 ID。
- `phone_tap` 接收同一会话中最新截图的 `screenshotId` 与预览像素坐标 `x`、`y`。插件将坐标换算成 Android 屏幕像素，点击后需要重新截图。
- `phone_adb` 接受 `shell` 和 `exec-out` 开头的参数数组。例如传入 `["shell","input","keyevent","KEYCODE_BACK"]`。通过此工具传递的坐标以 Android 屏幕像素为单位。
