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

默认演示目前已启用 060B。若重新构建或启动并需使用现场字幕，在同一 PowerShell 设置 `$env:CLASSROOM_DEV_CAPTION_INGEST = 'true'` 后运行启动脚本。以下命令均在仓库根目录执行。

1. 打开当前课堂的师生链接。从教师页地址栏复制完整地址，保留回环端口、`user=teacher-010c` 和 `classroom`，然后在教师页点击「开始课堂」。
2. 用 `pwsh -NoProfile -File platform/deploy/090a/start-live-captions.ps1 -ListDevices` 列出输入设备。现场操作者核对名称及音频后端，选定已获授权的实体麦克风编号。
3. 保持教师链接在剪贴板中，把下例的 `3` 换成选定编号并执行。入口从链接读取端口和课堂 UUID，核对课堂处于授课状态后，在终端前台启动 060A 与 060B。

   ```powershell
   pwsh -NoProfile -File platform/deploy/090a/start-live-captions.ps1 -TeacherLink (Get-Clipboard -Raw) -Device 3
   ```

4. 看到 `mic_ready` 后开始朗读，在学生端核对第一段、停顿和翻页。默认采集 140 秒，可用 `-Seconds` 调整。让采集到时自然结束，留出最后一句及停顿；识别器会刷新末段，relay 输出 `accepted event_id=…` 表示对应段已写入。终端提示正常结束后，在学生端核对末段，再在教师端点击「结束课堂」。
5. 需要提前中断时在字幕终端按 Ctrl+C。核对学生端最后收到的字幕，末段可能尚未送达。出现失败时按终端提示检查；例如 relay 返回 404 时，检查本次演示是否启用了 060B 及课堂链接是否仍有效。

可用同一入口回放已验收的单声道 16 位 PCM WAV。教师先开课并复制教师链接，然后执行以下命令。

```powershell
pwsh -NoProfile -File platform/deploy/090a/start-live-captions.ps1 -TeacherLink (Get-Clipboard -Raw) -WavPath (Join-Path $env:TEMP 'cjj-local-stt-060a/official-two-pauses.wav')
```

默认 Python 为 `%TEMP%\cjj-local-stt-060a\venv\Scripts\python.exe`。模型默认从同一工作目录下的 `sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20-mirror` 加载。用 `-PythonPath` 和 `-ModelDir` 可明确覆盖；模型路径也可通过 `STT_060A_MODEL_DIR` 指定。安装方法见 [060A 启动说明](../server/spikes/local_stt_060a/README.md)。

## 课件和代理

Web 端口只绑定宿主机 `127.0.0.1`，通过 Docker 服务名转发原业务路径和请求头。Nginx 的 multipart 请求体上限为 41 MiB，使用 HTTP/1.1 流式转发，客户端读入空闲超时 35 秒，上游写入和读取超时为 40、45 秒。API 按实际接收字节执行 40 MiB 文件、41 MiB 请求体及 30 秒总接收限制。

DB、API 和 worker 共享专用卷上的 `/var/run/postgresql` Unix 套接字路径。现有存储逻辑在套接字连接下以连接目录、端口、数据库名和 OID 计算对象范围。重建容器后路径与端口固定，同一 `pg-data` 卷保留数据库 OID，`pptx-data` 卷保留源文件。初始化日志输出迁移版本、课堂 UUID 和存储范围摘要，可在重建前后对照。将数据迁往新数据库或更改套接字路径前，应单独评审已有对象范围。

### 生成并重新上传图表课件兼容副本

课件因图表数据触发 `ACTIVE_CONTENT` 或 `EXTERNAL_RELATIONSHIP` 时，可以在本机运行离线工具。准备 Python 3.9 或以上版本，在仓库根目录执行，把示例路径换成实际课件和一个尚不存在的新文件名。

```powershell
Push-Location platform/server
try {
    python -X utf8 -m scripts.pptx_chart_compat --input 'D:/课件/课堂.pptx' --output 'D:/课件/课堂-兼容副本.pptx'
} finally {
    Pop-Location
}
```

副本中的图表使用原文件缓存，数据链接已移除。工具只处理标准图表独占的嵌入 XLSX 或外部数据关系，在本地检查包结构，不打开工作簿或访问图表外链。共享数据、缺少缓存、普通 OLE、ActiveX、宏或其他外链会使工具退出。按终端提示在 PowerPoint 中人工处理并另存。

看到命令提示正式解析器核对通过后，在教师端打开「D 准备与修订」→「PPTX 上传与解析预览」，选择生成的兼容副本，点击「上传并创建解析任务」。等到「任务 ready · 解析完成」及「已核对来源」，核对副本文件名和各页文字。需要核对图表外观时，在 PowerPoint 中查看兼容副本。

### 发布与读取预导出页图

1. 在教师端打开「D 准备与修订」→「PPTX 上传与解析预览」。选择实际要发布的 PPTX 并上传。等到「任务 ready · 解析完成」和「已核对来源」，点击「复制任务 ID」。如果上传时选的是图表兼容副本，下面也选择同一份副本。
2. 在装有桌面版 PowerPoint、课件所需字体及项目 Python 虚拟环境的 Windows 准备机上，保存并退出 PowerPoint。在仓库根目录用 PowerShell 7 执行。把本机端口、PPTX 路径换成实际值，`Get-Clipboard` 会读取上一步复制的任务 ID。

   ```powershell
   pwsh -NoProfile -File platform/deploy/090a/publish-page-images.ps1 `
       -Pptx 'D:/课件/课堂-兼容副本.pptx' -TaskId (Get-Clipboard -Raw) -Origin 'http://127.0.0.1:8080'
   ```

   也可以将 `-Origin` 换成 `-TeacherLink '从地址栏复制的完整教师链接'`。入口会核对链接课堂和任务属于同一课次。直接使用回环地址时，入口以本机演示教师身份检查任务所属课程的 owner 权限。需要指定 Python 时，使用 `-PythonPath`。

3. 终端显示「已发布 vN，共 M 页」。打开冻结了该课件版本的课堂，再用学生链接进入 A 页。请教师在 C 页翻页，学生端会显示同一页画面。若尚未创建课堂，在 D 页选择该 ready 版本创建课堂，再复制学生链接。

入口先比对实际上传文件的 SHA-256，再用 PowerPoint 导出并将每张图绑定到该任务的真实页 ID。可用同一命令重试相同页图，版本、页数和清单哈希保持一致。该版本已有不同页图时，使用原准备环境和字体重试，或在 D 页重新导入、取得新任务 ID 后发布新版本。权限和限额见 [页图接口约定](现场课堂接口设计-v1.md#050h-课件页图)。

图像按原画幅缩放，可用「全屏」扩大显示，也可用「交换主次画面」将课件放入小窗。展开课件下方的「查看第 N 页课件文字」可读同页原文。字幕和当页术语解释沿用原有入口。

等待同步或读图期间，主课件区显示当前已核对的冻结页文字。旧课件没有页图、权限校验失败或图像无法解码时，也显示文字。已发布当前版本而学生页仍显示文字时，可点击「重新同步」，确认学生链接对应的课堂冻结了该版本。浏览器通过同源 `GET /classrooms/{id}/ppt-pages/{page_id}/image` 发送现有开发身份请求头。

## 独立复验

按 [前端 README](../web/README.md) 设置 `PLAYWRIGHT_MODULE`。在仓库根执行 `node platform/web/tests/browser-docker-demo.ts`。脚本使用本机 Edge，在随机项目和回环端口验收。同一个新课堂覆盖课件导入、术语审核与冻结、字幕期间翻页、已保存小测、学生反馈和结课。脚本还检查 40 MiB 文件上限、代理限额、慢上传、停止恢复、queued 文件跨重建解析和 init 重跑。字幕接收开关只传给本次测试的 Compose，结束后清理测试容器、卷、网络和密钥。默认将证据写入 `platform/web/test-results/090B/`，可通过 `DEMO_090B_RESULTS_DIR` 指定另一目录。

脚本优先使用 060A 已安装的模型和双停顿 WAV。设置 `STT_060C_PYTHON`、`STT_060C_WAV` 和 `STT_060A_MODEL_DIR` 可覆盖本机默认路径。需要强制实测 WAV 时设置 `DEMO_090B_CAPTIONS=wav`，缺少文件会报错。缺少默认文件时，脚本通过同一个 060B relay 发送两条固定字幕并在证据中注明原因，此路径要求 `python` 可用。也可显式设置 `DEMO_090B_CAPTIONS=fixed` 验证固定字幕路径。

部署依据 [Compose 启动顺序](https://docs.docker.com/compose/how-tos/startup-order/)、[服务名解析](https://docs.docker.com/compose/how-tos/networking/)、[回环端口发布](https://docs.docker.com/engine/network/port-publishing/) 和 [命名卷](https://docs.docker.com/reference/compose-file/volumes/)。
