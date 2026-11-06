# PPTX 导入实现方案 050C

2026-11-05 · 待 PM 审核 · 范围为隔离开发环境与首版实现设计

依据 010B 批准的显式版本冻结和父版本 CAS、045 的统一组合工厂，以及 048CR 的旧草稿冲突、同键恢复和冻结内容回归。D08 已批准首版 PPTX，D05 外部协议、D06 数据政策、D09 容量与恢复参数待签认。当前 OpenAPI 有 41 项操作，`app.main:create_application` 挂载 34 项。导入、任务查询、文件元数据及课次课件页读接口尚未挂载，045 演示的 ready 数据来自虚构种子。

## 首版内容与来源

推荐在隔离进程中本地读取无宏 PPTX 的 OOXML 包，通过内部解析接口接收只读文件和资源预算，返回完整的有序页及区块，或单一结构化失败。外部解析可作为 D05 评审选项，须另签数据去向、认证、输入输出、页序与坐标语义、文件摘要绑定、超时/取消、重试/去重、错误和留存责任。本地方案无需传送课件，容易复跑并精确控制证据来源，代价是首版版式覆盖较窄。外部方案可能增加渲染、OCR 和复杂对象覆盖，需承担出域、供应方行为漂移和恢复成本。解析器的进程隔离与输入加固是本地方案的实现条件。 [Microsoft Open XML 页关系示例](https://learn.microsoft.com/en-us/office/open-xml/presentation/how-to-get-all-the-text-in-all-slides-in-a-presentation)

| 内容 | 首版建议 |
|---|---|
| 页序 | 按 `p:sldIdLst` 依次经关系 ID 解析实际 slide part，`page_number` 连续从 1 起。保留演示文稿序列中列出的隐藏页，保持来源页号稳定。空白页保留，缺少/重复 slide part、无法解析页或整包零页使任务失败。 |
| 文本 | 读取顶层 `p:sp/p:txBody`，含文本框、带本页文本的简单形状和占位符。按形状树次序，段内拼接文字 run、保留显式换行，段及块用 LF 分隔，不补项目符号、自动换行、版式文字或推断阅读顺序。统一去除 XML 不合法字符的输入通过拒绝处理，保留合法中文和空格，术语 quote 与实际 region 正文比较。 |
| 区块与坐标 | 每个有文本且有可靠几何的形状生成一个 `kind="text"` region。页左上为原点，用本页形状的 `a:xfrm` 和 `p:sldSz` 的 EMU 值归一化为 `[x,y,w,h]`。先在整数 EMU 验证正面积和在页内，再以一致精度量化左右/上下边界，用边界差得到宽高，保证四项均在 `[0,1]`、`x+w<=1`、`y+h<=1`，并写入 PostgreSQL numeric。旋转、翻转、缺失几何或出界形状保留可直接读出的页文本，省略 region。bbox 表示形状矩形。 |
| 其他形状、图片、表格 | 组合对象、继承版式、SmartArt、图表和表格单元格留待扩展。内嵌图片按包安全校验后忽略，不输出位图、OCR 或替代文本。外链和嵌入式可执行/活动对象按安全策略拒绝。 |
| 备注与动画 | 备注内容不进入课堂或术语证据，原文件访问仍遵循 D06。忽略动画、转场、播放时序，提取本页静态形状文字。 |
| 展示与降级 | 现有 Page 可用 `text=""`、`regions=[]` 表达图片页或空白页。界面切片可统一说明“此页无可提取文本”，有页文本但无区块时提示“此页无可定位文本证据”。不生成虚构证据。非空 ready deck 中的空白页可以作为课堂初始页，术语引用仍要求实际 region。 |

每次新导入生成新页 ID，`Page.version=1`，与 `deck_version` 区分。来源按 `Page.source_file_id → File.sha256` 加 `deck_id/deck_version/page_number` 定位。region ID 在页内唯一，建议按提取顺序生成固定宽度序号，与现有按 ID 排序的读取相容。包内 part 路径留在本次试验证据，公开 `Page` 的 `additionalProperties:false`。实现应以现有 Page、Region 和 File 形状验证投影。

## API 与提交顺序

所有路径相对 `/api/classroom/v1`，沿用统一错误信封、请求 ID 和 `Cache-Control:no-store`。查询经资源 → lesson → course 取归属，复用 owner 规则，即当前有效教师成员且为课程所有者。课次、任务、文件、课件或页不存在及跨不可见作用域返回 404。可见课程的非 owner 返回 403。课堂成员仍走既有冻结课件读取。

| 操作 | 处理与响应 |
|---|---|
| `POST /lessons/{id}/ppt-imports` · importPptx | multipart 仅一个 `file`，拒绝未知/重复字段和写 query。要求身份、CSRF、Idempotency-Key 及课次 `If-Match: "N"`。事务内新增 File、预留 deck、创建 queued ImportTask 并递增 lesson.version 一次。202 是原始任务快照，含 `id/lesson_id/file_id/version/时间/status`，预留的 deck 二元组，空 `ppt_page_ids`，空 `error_code`。客户端刷新课次取新版本，凭任务 ID 轮询。 |
| `GET /ppt-imports/{id}` · getImportTask | 200 返回一致快照。queued / processing 的页 ID 空，ready 按 `page_number,id` 查询 ID，failed 页 ID 空并给稳定 `error_code`。内部 attempt、租约、对象键和诊断细节不公开。任务存在且解析失败仍是 200，由 status 表达结果。 |
| `GET /lessons/{id}/ppt-pages?deck_id=…&deck_version=…` · listPages | 必须同时给明确 deck 参数，缺任一 422。校验 deck 归属于该课次，未知组合 404。未 ready 返回 `{items:[],next_cursor:null}`。ready 以 `(page_number,id)` 排序并做稳定游标分页，默认 20 最大 100。游标绑定 lesson、deck 二元组和排序锚点，非法或过滤不匹配 400。 |
| `GET /ppt-pages/{id}` · getPage | 按 ID 返回已发布 Page，限制 owner，未知及未发布页 404。文件元数据 `GET /files/{id}` 使用同一归属检查，200 投影 File，隐藏 `object_key`。 |
| 既有 `POST /lessons/{id}/classrooms` | 显式传同课次的 ready deck、属于该版本的初始页和具体术语版本。现有 `classroom.service.create` 持课次锁及 deck 共享锁，检查 ready、非空、页源文件一致、术语 included/confirmed、引用/quote 正确。未 ready 或无页为 422 FREEZE_NOT_READY，初始页或证据引用不匹配为 422 INVALID_REFERENCE。成功原子建立 seq0 课堂与术语包，读冻结 deck 继续按课堂已有三元组查。 |

### 上传与幂等

1. 在读正文前完成身份、CSRF、写请求头语法及 owner 预检，使用短事务并释放连接。沿用统一后端身份配置，开发用明确启用的虚构身份与占位 CSRF，生产会话与 CSRF 由身份实现单接线。文件名仅作受限显示和指纹字段，不能参与存储路径。由应用生成唯一的 staging ID、file ID 和随机私有 object key。
2. 分块暂存并计算 SHA-256 和实际文件字节数，限制整个 multipart 体积、部件数、头长度和接收超时。声明长度仅用于提前拒绝。用 `{file:{sha256,size_bytes,filename,media_type}}` 作规范 body，filename/媒体类型按明确稳定的规范化规则编码，保留原始 If-Match 字符串。复用 `execute_once` 的 method、path、JSON 和 If-Match 指纹，scope 为 `lesson:<id>`。boundary 变化不影响指纹。限制或格式错误导致无法生成指纹时可在此阶段拒绝。
3. 启用事务，`execute_once` 再次以共享成员锁鉴权，串行化同 actor/scope/key 并先查历史。同指纹直接回原 202 快照，带 `Idempotency-Replayed:true`，即使当前已 ready 或课次版本已变。随后用 GET 获取新状态。异指纹返回 409 IDEMPOTENCY_CONFLICT。两种命中都清除本次冗余暂存。权限撤销后按当前 ACL 拒绝重放。
4. 新操作锁 lesson 并校验 CAS 和版本上限，再核对文件名后缀、part MIME 和包基本类型。只接受 `.pptx`，开发建议允许 OOXML 演示文稿 MIME，允许缺省或 `application/octet-stream` 时仍须 ZIP 签名和 worker 包校验。建议 415 对应错误后缀、明确不匹配的媒体类型或非 ZIP 签名。具有 ZIP 签名但后续结构损坏或违反安全规则的文件交 worker 明确置 failed。
5. 隔离开发使用同卷私有目录。先在事务外完成暂存写入、关闭并同步，事务内在独占对象键护栏下执行同卷原子移动并确认对象已持久可读，随后依次插入 `file_metadata`、`deck_version(processing)`、`ppt_import(queued)`，推进课次版本。沿用 lesson 锁为该课次首个导入生成逻辑 deck_id，后续从已有导入预留记录沿用，并在锁内分配该 deck 的 `max(deck_version)+1`，包括失败预留。旧种子 ready deck 单独保留。worker 完成时不推进课次版本。由 `execute_once` 写入幂等回执，同一事务提交后才回 202。
6. 拒绝、断流和明确回滚后清理本次暂存。移入私有源文件目录后若提交结果未知，保留对象待核对，禁止直接删除。回收器只扫描本服务生成的键和过宽限期的对象，使用与提交相同的对象键事务级 advisory lock，在取得锁后重查 `file_metadata.object_key`，只清理无引用对象。暂存文件另用写入方持有的排他锁/活动标记与过期扫描配合，扫到活动文件就跳过。回收中断可重复运行，引用对象包含 failed 任务，由 D06 决定后续保留。对象目录与数据库之间没有共同事务，故必须覆盖“移动后、提交前”和“提交后、响应前”的故障点。远程对象存储须另验证持久性确认、条件写、围栏和跨实例回收，当前方案只以隔离的同卷存储为实施起点。

| HTTP | 示例 |
|---|---|
| 400 / 422 | BAD_REQUEST 用于畸形 multipart、写 query 或非法游标，VALIDATION_ERROR 用于缺失/重复/多余的 file 字段、缺 deck 过滤或非法字段值。 |
| 401 / 403 / 404 | UNAUTHENTICATED、CSRF_FAILED、FORBIDDEN、NOT_FOUND，先挡住未经授权的正文处理及敏感重放。 |
| 409 / 428 | VERSION_CONFLICT 或 IDEMPOTENCY_CONFLICT。沿用内容写入口的并发头校验规则，缺必需 If-Match 或 Idempotency-Key 为 428 PRECONDITION_REQUIRED。 |
| 413 / 415 | FILE_TOO_LARGE 用于接收字节超限，UNSUPPORTED_MEDIA 用于入口媒体判定失败。 |
| 429 / 503 | RATE_LIMITED 用于接入并发或队列背压，TEMPORARILY_UNAVAILABLE 用于暂存/数据库等临时不可用。未知写入结果只重发原请求；409 后先读当前课次/任务，再由用户发起新操作。 |

## 实际迁移与 worker 事务

核对 `platform/server/migrations/sql/010c_001.sql`，由 `migrations/versions/010c_001_baseline.py` 纳入 Alembic。既有约束与拟落实的服务责任如下。

| 表 | 现状与差异 |
|---|---|
| `file_metadata` | 课次归属、非负大小、64 位十六进制 SHA-256、唯一 object_key、版本与时间。现有 File 投影足够。源文件入库后由服务按不可变事实对待。 |
| `ppt_import` | queued/processing/ready/failed，课次内 file 与 deck FK、deck 二元组空值成对、ready 有 deck、failed 有错误。现有 `attempt` 默认为 0、`lease_until` 可空，`imports_pending(status,lease_until)` 为部分索引。没有可调度时间、attempt 非负、租约/状态配对、同 deck 任务唯一或文件与 deck 来源等值约束。 |
| `deck_version` | `(deck_id,deck_version)` PK，另有课次复合唯一键及同课次源文件 FK，状态 processing/ready/failed。缺 ready 终态和同课次逻辑 deck 唯一的 DB 保护。隔离版只允许导入服务创建和发布其预留版本，历史与已有种子保持各自归属。 |
| `ppt_page` | 全局唯一 id，课次内 deck/source FK，同 deck 页码唯一且为正，具版本和时间。FK 只保证文件在同课次，服务须验证等于 deck.source_file_id。 |
| `page_region` | `(ppt_page_id,id)` PK，kind/text 非空，四列 numeric 非负且边界和不超过 1。页及区块已有历史 UPDATE/DELETE 触发器，runtime 也仅 SELECT/INSERT。它们仍允许 INSERT，发布入口需持锁检查 processing，禁止向已 ready deck 添加页或区块。 |
| 任务租约参照 | `sign_job` 已有 `attempts/available_at/lease_until`，状态和资源语义不同。PPT 使用自身 `attempt` 作单调围栏，暂不共用字幕队列表。 |

建议实现期由迁移 owner 新增 `ppt_import.available_at timestamptz NOT NULL DEFAULT now()` 支持退避。调整 pending 索引以支持 queued 的 `(available_at,id)` 与 processing 的 `(lease_until,id)` 两种扫描。增加 `CHECK(attempt>=0)` 和非空 deck 的部分唯一索引 `(lesson_id,deck_id,deck_version)`。升级前核查负数及重复绑定，出现异常交 owner 修复。保留既有可空 deck 字段兼容历史记录，050C 路径始终预留；现有 ready 种子无需配套任务。租约配对与来源等值先由事务验证和隔离测试覆盖。若允许其他 DB 写入方，建议新增配对约束、带 source_file_id 的复合 FK 及 ready 后禁止更新/追加的触发器，由迁移 owner 设计并先调整现有“先写 ready 再写页”的测试种子。OpenAPI 不新增实体字段。契约 owner 应对 `listPages` 的两个 query 参数作操作级 required 声明（当前组件为 false），并固定页序游标、失败状态码和缺参 422，保留其他消费者引用的组件。

### 领取、重试与发布

1. 用数据库时钟，短事务中查询已到期 queued 或租约过期 processing，按各自到期时刻和 id 排序，`FOR UPDATE SKIP LOCKED` 领取。条件写 processing、`attempt=attempt+1`、新 `lease_until`，首次领取或状态变更递增任务 version/更新时间，提交后才执行。建议租约 30 秒、每 10 秒续期、最多 3 次，每次领取都有新的 attempt。续租按 id、processing、attempt 相等且旧租约尚有效条件更新，失败立即丢弃本次执行结果。
2. 下载/读取已提交私有文件、核对大小和 SHA-256，在事务外执行隔离解析。确定性文件错误、解析资源超限或源摘要不符直接失败。临时 IO/worker 中断按预算恢复，显式可重试错误设 queued、清租约并写 `available_at`，建议 5 秒、15 秒两级退避。租约过期时再次领取使旧 attempt 失效。超过最大次数时，即使末次 worker 已死，回收者也要持锁把任务与 deck 原子置 failed，清租约并给稳定错误码。ready/failed 均为终态，重传走新上传。
3. 成功者先锁任务行，再锁其预留 deck 行。验证 processing、attempt、未过期租约、deck 状态和 file 一致。校验完整 Page/Region 投影、页码连续、非空、数量/文本预算、所有源引用和 bbox，随后在同事务插入全部页及区块。最后用带 attempt 和 `lease_until > clock_timestamp()` 的条件更新任务，清租约，设置任务和 deck 为 ready；受影响行数异常则整个回滚。行锁持续到提交，领取者不会在发布事务中途换代。数据库响应丢失时重读任务，已 ready 就结束。
4. 失败、重排队和续租采用相同的围栏。旧 worker 晚到、续租失败或遇到终态时零写入。读侧在一个一致快照里检查 ready 并查页。写侧 lock 顺序为任务 → deck → 页/区块，发布不再锁 lesson 或 classroom；上传和冻结都先锁 lesson。上传或发布新版不会改写旧 deck、页、术语包、课堂状态或 seq。

## 隔离环境资源建议

以下为待审开发值。各指标需配置、拒绝需可观测，D09 以有效样本和容量压测签认。

| 指标 | 建议值 |
|---|---|
| 单文件及 multipart | 20 MiB，正文总量 21 MiB，1 个 file part，part 头 8 KiB，接收最长 30 秒。 |
| ZIP | 2,000 条目，展开总量 100 MiB，XML 单条目 2 MiB。每条目和整包的实际展开/压缩比上限 200:1，声明值先拒绝，读取计数再核验。 |
| 页与结果体积 | 1–100 页，每页最多 200 个文本区块，UTF-8 文本总量 1 MiB，序列化冻结 Deck 上限 4 MiB。以超限失败处理，保证现有冻结整包接口能完整返回。 |
| 解析执行 | 单次最多 10 秒墙钟，隔离进程到时强制回收，开发起点 1 并发、256 MiB 内存、受控临时盘。进程以最小权限、无网络运行。 |

在内存或有界流里读 ZIP 条目，不调用 extractall。拒绝绝对路径、驱动器、反斜杠、空段、点段和逃逸路径，处理大小写/编码歧义、重复名、ZIP 条目头不一致、符号链接、加密、异常压缩类型、CRC、截断和扩展数据。关系 target 通过 OPC 包内 URI 规则规范化，允许常规包内相对引用如从 slide 指向 layout 的 `../slideLayouts/…`，解析到包根之外、URL、External、歧义编码或缺失目标时拒绝。检查整个包的关系与内容类型，拒绝 VBA、宏启用类型、OLE、ActiveX 和嵌入式活动内容。XML 使用更新的受维护解析器，禁 DTD、实体和外部资源解析，限制字节、深度、节点及内存。读到不支持的合法静态对象可按表降级，结构错误、超限和安全拒绝均使整任务 failed。建议异步错误区分 `INVALID_ZIP`、`INVALID_XML`、`INVALID_PRESENTATION`、`NO_SLIDES`、`PAGE_LIMIT`、`UNSAFE_PACKAGE_PATH`、`EXTERNAL_RELATIONSHIP`、`ACTIVE_CONTENT`、`PARSE_TIMEOUT`、`SOURCE_INTEGRITY_FAILED`、`RETRY_EXHAUSTED`。记录安全原因、数量和耗时，不写原始正文、访问凭证或不受控 XML 到日志。 [Python ZIP 资源限制](https://docs.python.org/3/library/zipfile.html) · [Python XML 安全说明](https://docs.python.org/3/library/xml.html)

## 可派发切片与验收矩阵

| 切片 | 依赖与范围 |
|---|---|
| A · 开发上传、持久接收及只读接口 | 依赖 PM 批准 API 与迁移差异、统一后端和隔离存储目录。挂载 owner-only 导入、任务、File、指定 deck 页读取，完成 multipart 限制、文件护栏、CAS、回执和孤儿回收。先用 queued 数据和独立 ready seed 验证轮询、ACL 和页读取。若采用新的 multipart 依赖，版本及安全评审由 A 锁定。 |
| B · 隔离解析、租约与版本发布 | 依赖 A 的文件及任务协议、迁移和 PM 批准的 D05 本地边界及开发预算。实现包校验、隔离进程、有界解析、重领围栏、原子发布及现有课堂冻结回归。两片均用虚构数据；生产身份、远程存储、教师界面与外部协议各由 PM 另派。 |

| 验收项 | 方法与预期 | 050C 状态 |
|---|---|---|
| 正常解析及顺序 | 运行离线脚本，以两个中文页和 4 个 bbox 断言。只反转 slide ID 列表，结果顺序随之反转。 | 已验证 |
| 损坏、限额、安全 | 截断 ZIP、页上限 1、危险条目路径、第二页坏 XML、外部关系、DTD 均显式拒绝。 | 已验证试验样本，完整安全语料待 B |
| 合法变体及降级 | B 增加 Office/LibreOffice 实际输出、带段落/占位符/旋转和缺几何、图片页、表格/备注/动画、全空白及零页。校验所有页码/来源，检查无虚构 region；压力样例覆盖 ratio、大小、条目、CRC、宏、ZIP64/多卷、深层 XML、强杀进程与结果体积。 | 待 B |
| 上传、权限、幂等、回收 | A 在 harness 自建库测试。并行相同请求只创建一个 file/task/deck，lesson 仅加 1。相同文件不同 boundary 重放原 202，改 If-Match 或文件为 409。不同键同课次 CAS 只有一方成功。撤权、非 owner、跨课次、头部错误、超限、断流均验证无副作用。注入移动前后、提交前后故障，确认回收只删孤儿，保留已提交引用。 | 待 A |
| 多 worker 与恢复 | B 启动两个 worker，对同一任务用屏障固定时序。A 领取后停止续租，B 过期重领，A 尝试续租/失败/发布均零写入。B 发布后模拟丢回执并重试，确认页数等于预期且无第二个 ready 版本。覆盖末次 attempt 崩溃、退避、重启和超预算。 | 待 B |
| 原子发布 | B 在第一批页/区块 INSERT 后暂停。第二连接 GET 任务仍 processing、指定 deck 页列表为空、冻结返回 422。注入异常回滚并查询实际行数为 0。重跑后提交，第二连接一次读到 ready 与完整有序页/区块，File 摘要一致，缺页/错源/越界时整次拒绝。 | 待 B |
| 历史冻结 | B 上传 v1 后创建课堂 A（seq0），保存 snapshot、deck、pack 和来源引用。上传并发布同课次 v2，验证新页 ID 与 v1 不交叉，课堂 A 的 deck/pack/当前页/seq 和旧证据逐字段一致（排除 server_time）。用 v2 和 v1 页混配创建应返回 422，新课堂 B 显式选 v2 成功。验证旧页 UPDATE/DELETE 拒绝及发布入口拒绝向 ready deck 追加页/区块。 | 待 B |

D06 需签认源文件、解析结果、失败件、暂存与幂等回执的保留、删除、课堂历史例外及访问审计。D09 需签认上线的队列深度、并发、速率、延迟、重试预算与恢复目标。050C 的试验输出只用于评估本地解析路线，真实文件接入由 PM 审核后安排。
