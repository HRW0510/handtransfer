# SignCore 统一数字人 API V0.1

## 启动与首个请求

在提供动作资源的电脑上运行以下 PowerShell。首次生成会等待 Blender 完成。`--state-dir` 同时保存 SQLite 内容清单和文件缓存，重启时使用同一路径即可继续使用原 ID。本次测试服务使用独立状态目录。自行启动新实例后先生成自己的 ID。

```powershell
$dev = 'C:/Users/whr/handtransfer-dev'
$state = Join-Path $env:LOCALAPPDATA 'SignCore/integration-v01'
python -B "$dev/whr-algorithm/server/sign_api.py" --host 127.0.0.1 --port 18260 --blender-exe D:/signcore-ext/blender-4.2.23-windows-x64/blender.exe --mms-player-dir D:/handtransfer/vendor/MMS-Player-main --mms-dict-dir D:/handtransfer/.tmp_test_v02/dictionary --state-dir $state
```

另开窗口执行。已经运行本次测试实例时直接执行这段即可。

```powershell
$base = 'http://127.0.0.1:18260'
Invoke-RestMethod "$base/api/sign/v1/health"
$request = @{text='你好，谢谢。再见。';context=@{source='course';lesson_id='lesson_001'}} | ConvertTo-Json -Depth 4
$r = Invoke-RestMethod "$base/api/sign/v1/generate" -Method Post -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($request))
$id = $r.data.content_id
Invoke-RestMethod "$base/api/sign/v1/content/$id/status"
"$base/player/sign-embed.html?id=$id"
```

## 路径与参数

| 方法及路径 | 输入 | 返回 |
|---|---|---|
| GET `/api/sign/v1/health` | 无 | `{available:true,glosses:13}` 中数量为当前词典条目数，包含 REST。依赖缺失返回 503。实际浏览器可用性由播放器 ready 确认。 |
| POST `/api/sign/v1/generate` | UTF-8 JSON、最大 64 KiB。必填 text（去首尾空白后 1–2000 字符，有可处理片段）和 context.source。course 对应课程，delivery 对应任务。可传 course_id、lesson_id、task_id 等业务关联信息，宿主自行保存。布尔 options.subtitle 默认 true，options.autoplay 默认 false。 | 同步返回完整内容清单。生成耗时可能超过普通短请求，Blender 本身超时为 600 秒。 |
| GET `/api/sign/v1/content/{id}` | 生成响应的 64 位小写十六进制 ID | 完整清单。宿主保存 ID、原文版本及服务地址。生成过程和轮询无需绑定。 |
| GET `/api/sign/v1/content/{id}/status` | 同一 ID | `{content_id,status,coverage}`。当前实现只保存已生成内容，状态值为 ready。异步排队未开放。 |

成功响应结构为 `{success:true,data:{...},error:null}`。课程示例的真实 data 节选如下，完整请求与响应见同目录 `api-evidence.json`。

```json
{"content_id":"4e3c24ee522aa068d2eba76db47fb46f44ca56c187837bc4bba19022c7264403","status":"ready","coverage":"full","original_text":"你好，谢谢。再见。","player":{"asset_url":"/mms-out/132e13edb12eaa4f40b1.preview.json","mms_url":"/mms-out/132e13edb12eaa4f40b1.mms.csv","character_url":"/mms-character/gloria.glb","fps":30,"frame_start":1,"frame_count":326,"seconds":10.833},"warnings":[]}
```

`asset_url` 是逐帧动画，`mms_url` 是 MMS 表格，`character_url` 是角色。URL 都以服务 origin 为基准。`player.rows` 含 lead/sign/missing/tail，`subtitle.segments` 只含关联原文的行，seg 从 0 开始。帧号包含两端。起点秒数为 `(start_frame-frame_start)/fps`。`coverage` 为 full、partial 或 empty，以实际动作行判定。empty 表示全缺词，原文和缺词原因仍可阅读。

## 错误与降级

失败响应统一为 `{success:false,data:null,error:{code,message}}`。宿主继续显示原文，允许单独重试手语。

| 场景 | 代码 | 处理 |
|---|---|---|
| 400 参数、编码、文本、来源或选项无效 | INVALID_TEXT | 修正请求 |
| 404 内容或路由不存在 | CONTENT_NOT_FOUND | 核对服务地址、ID 与状态目录，按当前版本原文重新生成 |
| 200 含缺词警告 | UNSUPPORTED_GLOSS | 读取 warnings 的 seg、text、reason。缺词段播放 REST，保留字幕 |
| 502 合成失败 | GENERATION_FAILED | 检查 Blender 日志后重试 |
| 503 依赖或已生成文件缺失 | ASSET_NOT_FOUND | 检查角色、词典、动画文件或重新生成 |
| 浏览器加载模型、动画或全屏失败 | PLAYER_LOAD_FAILED | 监听播放器 error 事件，保留文本及重试入口 |
| 500 服务异常 | INTERNAL_ERROR | 查看服务进程日志 |

## 两台宿主联调

同机使用 `http://127.0.0.1:18260`。异机使用团队内可达的服务域名或机器局域网地址，服务绑定该网卡，宿主和播放器通过 HTTP(S) 页面访问。HTTPS 宿主需 HTTPS 服务或同源反向代理。本版为可信开发网络联调，部署到公共网络前需要认证、授权及请求配额。只分发程序与文档，资源按各自使用许可配置。
