# Docker 本机课堂演示

在 `D:/AI/hand/cjj-course` 运行。准备本机 Docker Engine 28 或更新版本、`docker compose` 插件、Linux 容器模式和 PowerShell 7。首次构建需要拉取基础镜像和锁定的 Python、npm 依赖。

## 启动与打开

```powershell
docker version
docker compose version
pwsh -NoProfile -File platform/deploy/090a/start-demo.ps1
```

启动脚本为项目 `cjj-demo` 创建两份随机密钥文件（如尚未准备），随后运行 `docker compose up -d --build`。它等 API 通过同源就绪探针，并用两种开发身份读回种子课堂后，打印 `Web`、`Teacher`、`Student` 三个实际地址。分别在浏览器标签页打开教师和学生链接。默认 Web 地址为 `http://127.0.0.1:8080/`。可用 `-Port 8081` 选择本机其他端口。

启动时使用 PostgreSQL 16 和两个虚构身份 `teacher-010c`、`student-010c`。保管 `.demo090a/cjj-demo/` 的两份密钥文件并限制本机访问权限。项目数据库卷已有数据时，请保留对应密钥。管理员密钥用于 PostgreSQL 首次引导与一次性初始化，API 和 worker 只使用运行角色密钥。

打开教师 C 页，依次开课、翻页、发布小测，在学生页看同步内容。教师也可以在 D 页上传 [两页样例 PPTX](../server/spikes/pptx_import_050c/fixture.pptx)，等来源和两页中文核对完成，选择第 2 页，确认术语包为空并创建未开课课堂。用「进入新课堂」和「复制学生连接链接」分别打开两端。

## 检查、停止与更新

```powershell
docker compose ps -a
docker compose logs --tail 60 init api worker web
docker compose stop
docker compose up -d
pwsh -NoProfile -File platform/deploy/090a/start-demo.ps1 -LinksOnly
```

正常启动时 DB 和 API 为 healthy，init 以 0 退出，worker 和 Web 保持运行。应用更新时重新执行启动脚本，重建镜像后沿用数据库、课件卷和原 UUID。init 迁移到 head 后核对运行角色；首次以一个事务写入虚构种子、冻结课堂和 UUID 标记。后续读取该标记并保留用户操作。非默认端口用原 `-Port` 再次运行启动脚本，或在直接调用 Compose 前设定对应的 `DEMO_WEB_PORT`。使用自定义 `-Project` 时，后续 Compose 命令用同一 `-p`，并将 `DEMO_SECRET_DIR` 设为 `.demo090a/<项目名>`。

只有明确要清空该演示时，才对相同项目单独执行 `docker compose down --volumes`。该操作删除数据库、PPTX 文件和套接字卷。下次启动会生成一个新的种子课堂 UUID。保留数据的日常停止使用 `docker compose stop`。

## 本地现场字幕

默认演示目前已启用 060B。若重新构建或启动并需使用现场字幕，在同一 PowerShell 设置 `$env:CLASSROOM_DEV_CAPTION_INGEST = 'true'` 后运行启动脚本。课堂状态为「上课中」时，识别结果才会写入。使用现场实际课堂 UUID，老师和学生打开同一课堂。

在本机已准备好的 060A 环境中，从仓库根运行下列命令。先在教师端点击「开始课堂」。列出设备后，现场操作者选择已获授权的实体麦克风编号。其他电脑的依赖和模型准备见 [060A 启动说明](../server/spikes/local_stt_060a/README.md)。

```powershell
$work = Join-Path $env:TEMP 'cjj-local-stt-060a'
$python = Join-Path $work 'venv/Scripts/python.exe'
$env:STT_060A_MODEL_DIR = Join-Path $work 'sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20-mirror'
$spike = 'platform/server/spikes/local_stt_060a'
$classroom = Read-Host '输入当前课堂 UUID'
& $python "$spike/local_stt.py" --list-devices
$device = Read-Host '输入已授权麦克风编号'
& $python "$spike/relay_to_classroom.py" --base-url http://127.0.0.1:8080 --classroom $classroom -- --device $device --seconds 140
```

终端显示 `mic_ready` 后开始朗读。现场彩排约两分钟，学生端核对出字、停顿和翻页。脚本结束并送出末段后，再在教师端结束课堂。可把末尾的麦克风参数换成 `--wav <单声道 16 位 PCM WAV 路径>`，用同一链路做音频回放。

## 课件和代理

Web 端口只绑定宿主机 `127.0.0.1`，通过 Docker 服务名转发原业务路径和请求头。Nginx 的 multipart 请求体上限为 41 MiB，使用 HTTP/1.1 流式转发，客户端读入空闲超时 35 秒，上游写入和读取超时为 40、45 秒。API 按实际接收字节执行 40 MiB 文件、41 MiB 请求体及 30 秒总接收限制。

DB、API 和 worker 共享专用卷上的 `/var/run/postgresql` Unix 套接字路径。现有存储逻辑在套接字连接下以连接目录、端口、数据库名和 OID 计算对象范围。重建容器后路径与端口固定，同一 `pg-data` 卷保留数据库 OID，`pptx-data` 卷保留源文件。初始化日志输出迁移版本、课堂 UUID 和存储范围摘要，可在重建前后对照。将数据迁往新数据库或更改套接字路径前，应单独评审已有对象范围。

## 独立复验

按 [前端 README](../web/README.md) 设置 `PLAYWRIGHT_MODULE`。在仓库根执行 `node platform/web/tests/browser-docker-demo.ts`。脚本要求本机 Edge，使用随机项目和回环端口，启动、验证后删除本次测试容器和卷，证据写入 `platform/web/test-results/`。测试包含双端授课、反馈、上传、创建、大小与超时、停止恢复、queued 文件跨重建解析和 init 重跑。使用上述启动入口另外保留 `cjj-demo` 供审核。

部署依据 [Compose 启动顺序](https://docs.docker.com/compose/how-tos/startup-order/)、[服务名解析](https://docs.docker.com/compose/how-tos/networking/)、[回环端口发布](https://docs.docker.com/engine/network/port-publishing/) 和 [命名卷](https://docs.docker.com/reference/compose-file/volumes/)。
