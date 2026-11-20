# 持久化课堂后端（045 待项目经理审核）

官方统一入口已挂载课堂、内容、术语、反馈和 PPTX 持久接收 REST。事务、ACL 与正式迁移沿用 010C。生产身份默认拒绝。开发启动和 PPTX 配置见文末。

## 干净环境

已实测 Windows x64、CPython **3.9.13**、PostgreSQL **16.6**。本轮支持基线为该组合，其他 Python/数据库版本未验证。固定直接依赖见 requirements.in，完整传递依赖见 requirements.lock；二者只安装到项目虚拟环境，不修改系统 Python。生产 Python 版本及升级由 PM 另行决定。

在 PowerShell 执行：

```powershell
Set-Location D:/AI/hand/cjj-course/platform/server
python -m venv .venv
.venv/Scripts/python.exe -m pip install -r requirements.lock
.venv/Scripts/python.exe -m pip check
```

`.venv/.tools/.test-runs/.env` 均忽略，不提交环境、工具、数据库、日志、密码。示例配置仅含虚构值。程序不打印环境变量或 DSN，不加载 `.env`；实际配置由调用进程注入。

## PostgreSQL 16 便携工具与隔离验收

不安装全局服务，不扫描/连接已有库。优先通过 `CLASSROOM_TEST_PG_BIN` 指定已可用的 PostgreSQL 16 bin 目录（此参数仅选工具，不接收数据库地址）；默认使用本目录 `.tools/pgsql/bin`。Windows 可从 [PostgreSQL 官方 Windows 下载页](https://www.postgresql.org/download/windows/) 指向的 EDB 便携发行包获取工具。本轮使用 [EDB 16.6-1 二进制包](https://get.enterprisedb.com/postgresql/postgresql-16.6-1-windows-x64-binaries.zip)。下载须按运行环境的正常权限流程批准。

```powershell
New-Item -ItemType Directory -Force .tools | Out-Null
Invoke-WebRequest -Uri https://get.enterprisedb.com/postgresql/postgresql-16.6-1-windows-x64-binaries.zip -OutFile .tools/postgresql.zip
Get-FileHash .tools/postgresql.zip -Algorithm SHA256
.venv/Scripts/python.exe -c "import zipfile; z=zipfile.ZipFile('.tools/postgresql.zip'); z.extractall('.tools', members=[n for n in z.namelist() if n.startswith(('pgsql/bin/','pgsql/lib/','pgsql/share/'))])"
.venv/Scripts/python.exe -m pytest -q -s --tb=short
.venv/Scripts/python.exe -B ../spec/validate_spec.py
```

pytest 自动 initdb 自建 `.test-runs/010c-<uuid>/data`，随机空闲本机端口、SCRAM 随机密码；只监听 127.0.0.1。测试创建的库名固定以 `c010c_` 开头，每例独立库。迁移账户 `c010c_admin` 与 `c010c_runtime` 分离，真实测试后者无法 CREATE/ALTER/DROP，历史表连 UPDATE/DELETE 授权也没有；所有 14 张历史表另以迁移 owner 验证触发器，避免仅验证权限而漏验触发器。工具不存在则显式跳过 DB 测试，不能将 skip 计为数据库验收通过。测试启动失败则失败退出，不能回退到用户库。

成功或测试断言失败均通过 fixture 清理本单数据库、停止本单 PostgreSQL、校验绝对目录边界和 marker 后删除本单目录。若进程被强制终止或初始化中断，先结束相应测试运行，再执行：

```powershell
powershell -NoProfile -File scripts/cleanup-owned.ps1
```

该脚本仅处理本目录 `.test-runs/010c-<uuid>` 且有 ownership marker 的路径；只通过该 data 目录停止对应 PG，不停止系统服务。无需操作者提供真实库地址，也没有 reset/drop 未知 schema 的测试选项。工具和 venv 可留供复测，不属于常驻服务。

## 启动、配置与迁移

```powershell
# 无数据库时 health=200 / readiness=503；默认生产身份下业务401。
$env:CLASSROOM_ENV='production'
$env:CLASSROOM_DEV_IDENTITY='false'
.venv/Scripts/python.exe -m app
```

官方启动入口固定 `127.0.0.1`，端口默认 8010，可用 `CLASSROOM_PORT` 设置。不接受 host 配置。运行连接通过 `CLASSROOM_DATABASE_URL` 注入，使用 psycopg PostgreSQL DSN。readiness 检查真实连接、迁移版本和 outbox 表；断库/未迁移时503，不泄漏连接异常。

只有同时显式设置 `CLASSROOM_ENV=development` 与 `CLASSROOM_DEV_IDENTITY=true` 才注册 `/development/identity`。此 GET 探针接受 `X-Development-User: teacher-010c` 或 `student-010c` 两个虚构身份；未提供/其他值401。production/test 环境开启开关会启动失败。身份 Adapter 协议预留生产接入，ProductionIdentity 始终401；不存在真实注册、密码、SSO、成员写入口或 Cookie/CSRF 实现。

迁移入口由迁移 owner 使用，连接需通过部署密钥机制注入 `CLASSROOM_MIGRATION_URL`（SQLAlchemy `postgresql+psycopg://...`）。本轮仅对 harness 自建库执行，未接入任何用户已有数据库：

```powershell
.venv/Scripts/python.exe -m alembic upgrade head
.venv/Scripts/python.exe -m alembic current
```

`010c_001` 固化完整32表、索引、延迟FK和历史保护触发器，去掉原 SQL 顶层 BEGIN/COMMIT，交由 Alembic 单事务管理。测试保持与 spec 正文一致。`050e_001` 补充 PPTX 调度字段、索引和预留约束，遇到历史重复预留或负 attempt 会整体回滚。当前 head `050h_001` 增加私有页图发布表及页图表。API 和 worker 均由迁移 owner 先升级，运行进程永不自动迁移。升级后由部署初始化器调用 `grant_runtime` 刷新运行角色权限。

上线后的回退策略为前向修复/受控备份恢复。downgrade 内置双重限制：库名必须 `c010c_` 前缀且 `CLASSROOM_DISPOSABLE_ROLLBACK` 精确等于库名；测试仅在自己刚建的库中临时启用该值。此处不提供面向真实环境的破坏性重置命令。

迁移后新建独立运行角色：通过密钥注入 `CLASSROOM_RUNTIME_ROLE`/`CLASSROOM_RUNTIME_PASSWORD` 后，可由迁移 owner 执行 `.venv/Scripts/python.exe -m scripts.provision_runtime`。已存在角色会拒绝新建；不会复用 owner。该脚本撤销 public schema 的 PUBLIC CREATE 并给运行角色授予业务 DML、schema USAGE、迁移版本只读权限；历史表仅 SELECT/INSERT。新迁移之后须重新审查并配置授权。生产部署的角色继承、连接访问策略和密钥管理仍需专项审核，本轮验证的是隔离实例中配置出来的权限。

## 后续模块接口与责任

`Database.transaction()` 提供 psycopg dict-row 连接、一次提交/异常全回滚、固定 search_path 和超时；`transaction(snapshot=True)` 是 REPEATABLE READ READ ONLY，一致性快照不得执行成员行锁或写操作。没有全局连接池，应用/存储连接重建不会丢事实。

`acl.member/owner/classroom_teacher` 校验有效用户、有效成员、教师角色、owner/课堂教师；`acl.frozen_page/media_course` 验证冻结页/媒体课程归属。成员检查持共享锁，撤权写必须取同一行排他锁。生产业务须先调用 ACL，再锁幂等键，再锁课堂/父内容行，再锁子行；不能把存在性 FK 当成授权。

`execute_once(...)` 每次先调用调用方的 authorize（重放也鉴权），事务级稳定 advisory lock 串行化同 actor/scope/key，绑定原 method/path/body/If-Match 指纹；命中重放完整已存状态码和 JSON，异指纹409；新结果与业务副作用同事务。调用方须先验证请求头、Cookie/CSRF（尚未实现）、body 类型和 scope，再传入受控 operation；CAS/状态/业务校验在 operation 内，在重放之后进行。没有幂等过期清理策略。

`lock_classroom(...)` 是课堂行锁与 CAS；`append_event(...)` 在同一连接追加 seq/version、经过完整事件 schema 校验的日志和 outbox，禁止超过 JS 安全整数；调用方负责状态更新、完整 term_usage、事件类型和资源语义。`current_caption(...)` 在课堂→字幕锁顺序下检查 live 与当前文本版本，旧回调409 STALE_TEXT；调用方须在同事务内完成结果/receipt 和业务校验。端点、任务执行器和 WS 屏障均未实现。

SQL 拒绝：错误复合引用、非法枚举/成对空值/状态时间、两个 active publication、历史 UPDATE/DELETE、publication 内容 UPDATE。SQL 不自动保证：有效成员角色、owner 一致性、ready页完整性/deck ready后保护、term sources/quote/课次语义、quiz页与冻结deck、JSON内容与引用字段一致、合并无环、不重开/冻结绑定不变、active状态双向一致、事件与状态语义、outbox完整配对、sign 当前版本选择。已有 ACL/事件/当前字幕基础覆盖其中部分，其余明确留给040课堂/050内容/070反馈及060适配业务用例；不得仅凭32表已迁移宣称这些规则已完成。

测试使用驱动事务示范 start/end/字幕修订，不构成这些业务路由实现。没有验证生产 Cookie/CSRF、外部 Adapter、WS、多实例协调、备份恢复、worker租约恢复、容量、真实身份或真实数据上线。

## 045 官方统一入口

在 server 目录执行 `.venv/Scripts/python.exe -m app`，内部使用 `app.main:create_application`，固定监听 `127.0.0.1`，端口默认 8010，可用 CLASSROOM_PORT 调整。统一入口共挂载 39 项业务操作，涵盖课堂 14 项、内容 11 项、术语 5 项、反馈 4 项和 PPTX 5 项。operationId 映射批准的 OpenAPI。create_app 供模块独立组装。

普通启动不迁移、不seed、不创建/重置数据库。CLASSROOM_DATABASE_URL 是运行角色 psycopg DSN；CLASSROOM_MIGRATION_URL 是迁移owner的SQLAlchemy DSN，二者分离。示例.env不会自动加载。默认 production 身份拒绝业务401，X-Mock-User、客户端role和Cookie不能当作登录。development+dev_identity才接受两名虚构用户；production/test启用开发开关会拒绝启动。

/health 为进程存活200；/readiness 检查真实连接、迁移版本和outbox，故障503。四模块数据库连接异常统一503 TEMPORARILY_UNAVAILABLE，不含DSN/异常正文。成功和错误都带 Cache-Control:no-store、X-Request-ID；错误信封request_id与响应头一致。

## 045 独立虚构演示

```powershell
Set-Location D:/AI/hand/cjj-course/platform/server
.venv/Scripts/python.exe -m scripts.development_demo
# 自定端口并定时退出，默认删除本次数据
.venv/Scripts/python.exe -m scripts.development_demo --port 8010 --duration 30
# 保留本次数据供审核，但仍停止API/PG
.venv/Scripts/python.exe -m scripts.development_demo --keep-data
```

工具来自已有便携PG，可通过 --pg-bin 或 CLASSROOM_TEST_PG_BIN 指定；缺失直接失败，不安装全局服务。沙箱阻止PG启动时按正常审批重跑，不回退用户库。脚本参考既有harness的隔离/授权模式，但不import tests。没有数据库URL/reset参数，不操作已有库。

每次创建 .test-runs/demo045-UUID 独立目录、UUID数据库、随机PG端口及密码，PG仅监听127.0.0.1。迁移账户demo045_admin与低权限demo045_runtime分离；迁移临时环境变量会恢复。输出仅含cluster、PG端口、根URL及实体ID。种子全部虚构：一课程/课次、两页带region的ready deck、专业确认且included的术语/来源/审计、小测及teacher-010c/student-010c。通过批准课堂service冻结not_started/seq0课堂。文件元数据为占位，不提供真实文件或冒充PPT解析；手语资源缺失，不代表审核。

Ctrl+C、duration到期或初始化异常会停止本次API进程树/PG；只按持有的Popen PID清理自己启动的进程树。目录删除前核查绝对边界和ownership marker。Demo.stop_api()/start_api()只重启API，PG和已提交事实继续存在。默认退出删除本次目录；--keep-data只保留私有数据/日志供人工审核，没有自动恢复/接管旧目录入口。强制结束父进程可能跳过finally，需核查本次marker/进程后处理；旧cleanup-owned.ps1只处理010C，不适用于demo045。

## 前端下一单开发契约

- 根URL http://127.0.0.1:8010，业务前缀 /api/classroom/v1。本单未接前端、未配置跨源CORS；下一单需确定同源代理或另行批准CORS。
- 全部请求：X-Development-User: teacher-010c 或 student-010c。仅显式development+dev_identity可用；生产身份未接入。
- 写请求：Content-Type:application/json、X-CSRF-Token:development-placeholder、Idempotency-Key:本次操作唯一键、If-Match:带双引号整数版本。CSRF只检非空头存在，任意非空值没有生产会话绑定校验效果。缺CSRF时内容/术语403 CSRF_FAILED，课堂/反馈428 PRECONDITION_REQUIRED，保留已批准模块差异。
- 课程GET /courses → /courses/{id}/lessons；演示课堂ID取启动JSON的classroom。现规范没有课堂列表API，不能猜mock ID。创建课堂POST /lessons/{id}/classrooms返回ID，需具体deck/version、首张page和term_refs版本。演示其他实体以demo045-命名，classroom是当次UUID。
- 列表读取items和next_cursor；默认limit20、最大100。保持资源/身份/过滤参数，将非空cursor原样URL编码请求下一页直到null。不同模块游标不可互换，不假设首屏全量。snapshot全量读取课堂当前状态，deck/term-pack读取冻结事实。
- If-Match取最新目标version：创建课次/术语用course.version；创建小测/课堂用lesson.version；课堂控制/反馈创建用snapshot.version；内容/术语编辑用实体version；处理反馈用feedback.version。术语编辑和专业审核分别新增版本，冻结选included+confirmed具体版本。
- 超时/丢响应只重发原method/path/body/If-Match/Idempotency-Key，不能更换键或版本；重放头Idempotency-Replayed:true。409不自动重试，刷新后由用户解决冲突再发起新操作。反馈PATCH后GET /feedback/{id}核对。
- 学生snapshot中active_quiz非空进入B，关闭后为空回A。术语/小测后续版本不改变冻结包/发布历史。反馈正文字段为text，可带ppt_page_id、成对caption_id/caption_text_version、成对term_id/term_version，引用实际冻结上下文。

## 050D 隔离开发的 PPTX 持久接收

在显式开发身份环境下，把 CLASSROOM_PPTX_STORAGE_ROOT 指向一个已创建的本地私有绝对目录。限制目录访问权限，仅允许 API、worker 和回收命令的运行账户访问。每套隔离数据库使用专用目录。配置缺失、不可用或磁盘写入失败时，上传返回 503 TEMPORARILY_UNAVAILABLE。读取任务、File 元数据及页使用数据库快照。

| 环境变量 | 默认值 |
|---|---:|
| CLASSROOM_PPTX_MAX_FILE_BYTES | 40 MiB |
| CLASSROOM_PPTX_MAX_BODY_BYTES | 41 MiB |
| CLASSROOM_PPTX_MAX_PARTS | 1，设 0 拒绝全部部件 |
| CLASSROOM_PPTX_MAX_PART_HEADER_BYTES | 8 KiB |
| CLASSROOM_PPTX_RECEIVE_SECONDS | 30 秒 |

- 上传使用标准浏览器的单文件 multipart/form-data，字段名为 file。限制按实际接收字节计数。超限返回 413。断流、超时或不完整的 multipart 返回 400。仅接受 `.pptx` 后缀，part 类型可为 PPTX MIME、application/octet-stream 或省略，且文件必须以 ZIP 本地文件头签名开始。文件名使用 UTF-8，做 NFC 和首尾空白规范化，最大 255 字节。MIME 取小写类型，省略时归为 application/octet-stream。
- 在 `/api/classroom/v1/lessons/{id}/ppt-imports` 上传，写头沿用开发 CSRF、原始课次 If-Match 和 Idempotency-Key。上传键接受 1–512 个可见 ASCII 字符。202 返回 queued ImportTask。轮询 `/api/classroom/v1/ppt-imports/{id}`，通过 `file_id` 查询 `/api/classroom/v1/files/{id}`。同键用原始 If-Match 和同一规范内容重试可取得原 202 与重放头。
- `/api/classroom/v1/lessons/{id}/ppt-pages` 要求 `deck_id` 和 `deck_version`。ready 版本按页码和 ID 翻页，未 ready 返回空列表。`/api/classroom/v1/ppt-pages/{id}` 读取已发布页。这五个操作均按课程 owner 鉴权。

同一配置下可定向执行回收，宽限期以秒计，须为正整数。下例用 300 秒。命令扫描配置根目录本层，按数据库名、OID、数据库服务端地址和端口限定对象名称范围，取与写方相同的键锁后重新查 File 引用。数据库连接端点变更前需单独核对旧对象范围。

```powershell
.venv/Scripts/python.exe -m scripts.collect_pptx_orphans --root $env:CLASSROOM_PPTX_STORAGE_ROOT --grace-seconds 300
```

## 050E 隔离开发的 PPTX worker

在后端目录启动，复用官方 API 的 `CLASSROOM_ENV=development`、runtime 数据库 URL 和本地私有存储配置。worker 由以下命令显式启用，每个实例串行处理任务。加 `--once` 处理至多一项到期任务后退出，常驻模式可用 Ctrl+C 结束。软退出会终止正在运行的解析子进程，并在租约仍有效时按退避重排队。强制退出后由另一个实例在租约到期时恢复。

```powershell
.venv/Scripts/python.exe -B -m app.pptx.worker --enable --once
```

| 环境变量前缀 | 配置后缀与默认值 |
|---|---|
| `CLASSROOM_PPTX_` | `LEASE_SECONDS=30`、`RENEW_SECONDS=10`、`MAX_ATTEMPTS=3`、`BACKOFF_SECONDS=5,15`、`POLL_SECONDS=0.5` |
| `CLASSROOM_PPTX_` | `TIMEOUT_SECONDS=10`、`MEMORY_BYTES=268435456` |
| `CLASSROOM_PPTX_PARSE_` | `INPUT_BYTES=41943040`、`ENTRIES=2000`、`EXPANDED_BYTES=104857600`、`RATIO=200` |
| `CLASSROOM_PPTX_PARSE_` | `XML_BYTES=2097152`、`XML_DEPTH=64`、`XML_NODES=250000`（每包） |
| `CLASSROOM_PPTX_PARSE_` | `PAGES=100`、`REGIONS_PER_PAGE=200`、`TEXT_BYTES=1048576`、`OUTPUT_BYTES=4194304` |

同一队列的 worker 应使用相同尝试预算和退避配置。领取与写入使用 PostgreSQL 时钟，任务状态、attempt 和租约保护续租与提交。确定性文件错误、摘要不符和限额错误直接终止。临时 IO 或进程故障消耗尝试预算，耗尽时任务为 `failed`，错误码 `RETRY_EXHAUSTED`。任务 GET 用 200 返回该状态与错误码。源文件按既有回收策略保留。

解析进程只接收通过字节数和 SHA-256 核验的源文件快照，通过受限 stdout 返回结构化结果。Windows Job Object 约束内存、子进程数和退出清理，POSIX 路径使用地址空间限额和墙钟计时器。解析器的 Python 审计钩子阻止套接字和启动子进程。开发隔离仍使用 worker 的 OS 帐号，生产帐号、出网隔离和容量需单独审批。首版提取顶层文本、保留隐藏页及空白页。图片等静态对象通过包校验后略过，缺可靠几何的形状只贡献页文本。ready 课件在创建课堂时显式传 deck 版本和该版本的初始页。
