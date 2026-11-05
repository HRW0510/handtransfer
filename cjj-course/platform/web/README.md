# 统一现场课堂入口（Mock / 持久化开发后端）

React + TypeScript + Vite。根入口复用已验收的 StudentClassroom（A/B）与 TeacherClassroom（C/D），默认仍是本机 Mock；只有显式设置 `VITE_CLASSROOM_MODE=persistent-development` 才连接 045 PostgreSQL 开发后端。两种模式都不是生产登录、WebSocket 或实际媒体。

## 模式一：本机 Mock（默认）

仓库根第一个 PowerShell：

```powershell
python -B platform/mock/server.py --port 8765
```

第二个 PowerShell：

```powershell
Set-Location D:/AI/hand/cjj-course/platform/web
npm ci --cache .npm-cache
$env:VITE_CLASSROOM_MODE='mock'
Remove-Item Env:CLASSROOM_API_TARGET -ErrorAction SilentlyContinue
npm run dev
```

| 入口 | URL |
| --- | --- |
| 教师 C/D | http://127.0.0.1:5173/?user=teacher-demo&classroom=class-demo |
| 学生 A/B | http://127.0.0.1:5173/?user=student-demo&classroom=class-demo |
| 第二学生 | http://127.0.0.1:5173/?user=student-peer&classroom=class-demo |
| 020 独立预览 | http://127.0.0.1:5173/src/student/preview.html |
| 030 独立预览 | http://127.0.0.1:5173/src/teacher/preview.html |

Mock 请求仍使用 `X-Mock-User: teacher-demo / student-demo / student-peer`，不写开发 CSRF 头。`class-demo`、`class-empty` 和模拟字幕/手语驱动只属于 Mock。开发服务默认只监听 `127.0.0.1:5173`，端口占用即失败；不要重置或关闭他人服务。

## 模式二：persistent-development

### 1. 启动自建 045 演示并取得 UUID

在 `platform/server` 执行：

```powershell
.venv/Scripts/python.exe -m scripts.development_demo --port 8010
```

脚本只创建自己的隔离 PostgreSQL、迁移、虚构种子和 API，不连接用户数据库。从启动 JSON 复制 `classroom` 的 UUID 和 `root_url`；本模式没有课堂列表接口，不能使用 `class-demo`、`class-empty` 或 Mock 小测 ID。

- 普通启动目标为 `http://127.0.0.1:8010`，业务前缀 `/api/classroom/v1`。
- Ctrl+C 停止本次 API/PostgreSQL，默认删除本次数据。
- `--keep-data` 仅保留本次私有数据/日志供人工审核，仍停止 API/PG；没有接管旧目录或自动恢复旧演示的入口。
- 同一演示进程内刷新页面或点击“重新同步”即可从 PostgreSQL 恢复状态。测试 helper 可调用 `Demo.stop_api()/start_api()` 验证同一 PG 上重启 API；没有给后端增加公开 restart 接口。

### 2. 启动前端代理

另开 PowerShell：

```powershell
Set-Location D:/AI/hand/cjj-course/platform/web
$env:VITE_CLASSROOM_MODE='persistent-development'
$env:CLASSROOM_API_TARGET='http://127.0.0.1:8010'  # 可省略；持久化模式默认此地址
npm run dev
```

打开两个独立标签，将 `<classroom UUID>` 替换为启动 JSON 的实际值：

```text
http://127.0.0.1:5173/?user=teacher-010c&classroom=<classroom UUID>
http://127.0.0.1:5173/?user=student-010c&classroom=<classroom UUID>
```

也可在根工具栏输入 UUID 后点击“连接课堂”。缺少或输入非法 UUID 时只显示提示，不启动课堂轮询。工具栏的“实际发送”显示真实请求身份：

| 页面角色 | 请求头 |
| --- | --- |
| 教师 | `X-Development-User: teacher-010c` |
| 学生 | `X-Development-User: student-010c` |

持久化模式没有 `student-peer`，不会把它静默映射为 `student-010c`。写请求带 `Content-Type: application/json`、`X-CSRF-Token: development-placeholder`、原 `If-Match` 和每次新操作唯一的 `Idempotency-Key`。该 CSRF 只是开发占位，不是生产会话绑定校验。后端拒绝身份时显示原 401，绝不回退 Mock 或绕过认证。

`CLASSROOM_API_TARGET` 只在显式持久化模式覆盖目标；Mock 默认 `http://127.0.0.1:8765`。Vite 开发/预览同源代理避免另改后端 CORS，不提供复杂运行时切换。静态产物仍需同源反向代理，Vite 配置不是生产网关。

## 共享适配行为

- `src/shared/api.ts` 固定启动/构建模式，UI 角色只在适配器映射为获批开发身份；不可变 `WriteRequest` 绑定模式、API 基址、实际身份、路径和课堂作用域。切换代次后不能向另一目标重发旧写请求。
- 网络未知结果只用同一个请求对象重试，保留 method/path/body/If-Match/幂等键。409 仅刷新并保留人工核对，不刷新版本后自动重发；反馈 PATCH 后仍 GET 核实。持久化模式拒绝 `simulate/*` 模拟驱动。
- `lessons`、`terms`、`quizzes` 与 `feedback` 逐页读取 `items/next_cursor`，游标原样 URL 编码且每个资源独立。重复游标、取消、异常格式都会报错；默认可见上限 1000 条，超过即明确报错，不把首页或截断结果冒充全量。
- 身份/课堂变化新建 controller 代次，取消旧读取并重建页面；反馈草稿和写重试对象不跨代次。快照/事件严格校验、事件缺口和持续冲突阻断保持原实现。
- 教师和学生仍通过同一 HTTP 快照/事件轮询读取同一后端状态。无 WS、生产认证、实际媒体或评分。
- D 页“课件与课堂”显示当前课程实际版本、全量课次列表和当前授课课次标记。Mock 保留只读课堂准备信息；只有持久化开发、有效课堂作用域且课程 owner 与教师身份核对一致时可写。课程改名和课次编辑都以打开草稿时 GET 得到的版本为 CAS 基线，普通保存不会静默采用其他窗口推进的新版本；每次新建课次仍先 GET 当前父课程取得 CAS。新建只发送 `title/planned_minutes`，编辑课次会校验同课程归属。预计分钟数为 1–2147483647 的整数。
- 课程/课次保存沿用完整原请求重放。取得可信写响应后只 GET 当前对象，并刷新必要的课次列表和父课程版本；同版本严格核对 ID、归属和写入字段，更高版本保留本次写响应版本并采用最新界面数据，旧版本或同版本字段不符保持待核对。列表不含新 ID 或版本偏低时保持锁定；真实 409 保留草稿和编辑基线并读取最新对象供人工核对。创建、列表选择和编辑其他课次均不切换课堂快照的授课课次，也不开课。
- D 页“小测准备”仅在 `persistent-development`、有效教师课堂作用域、冻结内容加载且同步就绪时启用。Mock 明确不提供内容保存 API，新建/编辑/保存保持禁用，不用内存数据或 toast 假装成功。
- 小测编辑覆盖标题、说明、正文、代码、稳定唯一 ID 的跟练步骤及当前冻结课件页。点击“编辑当前版本”始终先 `GET /quizzes/{id}`，历史版本仍只读；新建先重读课次取得父 `version`，编辑使用本次加载的小测 `version` 作为 CAS。
- 内容 POST/PATCH 由教师局部会话经 `ClassroomApi.execute` 发送；课堂控制路径限制不变。写前校验/准备失败或首次写入被明确拒绝时保留草稿，可修正后保存。已发送但结果未知（断网、5xx、无法解析或不可信的成功响应）时保留完整原请求，只允许使用相同方法、目标、正文、If-Match 与幂等键重放。重放被鉴权或服务拒绝不能证明此前未执行；确认是写入 CAS `VERSION_CONFLICT` 时，保留草稿并读取最新版本供人工核对，不自动重发。
- 拿到可信写响应后，保存目标及内容在本次会话中保留。“重试保存核对”只发指定版本 GET 和 C/D 列表 GET；读失败、内容不一致或列表失败都保持锁定，不会重发 POST/PATCH 或误报写入冲突。两项核对均通过才解锁编辑、普通保存、新建/切换和关闭。作用域切换取消旧请求，待核对状态不跨会话。
- 保存成功必须再 `GET /quizzes/{id}?version=N` 核对，并单独刷新 C/D 共用的小测列表。保存只追加内容版本，不自动发布，不改变活动 publication 或学生正在查看的 B 快照；教师在 C 明确选择版本后才发布。
- D 页“课程术语”分为课堂冻结包只读历史和“课程当前术语”工作区。后者仅在持久化开发、课堂/课程校验完成、有效 owner 教师且同步就绪时启用；Mock 不读取可变草稿，只保留冻结包只读展示。
- 新建术语先 GET 课程版本；编辑与专业审核都先 GET 当前术语。创建严格发送六个 `TermWrite` 字段，界面固定显示候选/待审核，不显示不会提交的收录选项；保存后的编辑阶段才发送名称、英文、编码、别名、解释、来源及 candidate/included/ignored 收录状态，已合并条目只读。专业审核只发送 `decision`，草稿未保存时不能审核。
- 新来源只能选自当前冻结 deck 的真实页/区块，引文为区块原文非空子串，页+区块组合唯一；编辑保留当前 deck 无法定位的合法历史来源。确认专业解释要求非空解释和真实来源。专业解释审核、收录、手语资源审核及可懂度分别展示，后两者不在本页编辑。
- 术语保存/审核沿用原请求重放和指定版本 GET 核对，随后只刷新课程当前术语列表。待核对提示与恢复按钮位于工作区级别，从列表直接审核且未打开草稿时也能恢复原请求或只读核对。来源按页 ID、区块 ID、deck 版本和引文的实际值比较，兼容后端来源排序及 JSON/JSONB 对象字段乱序；审核同时绑定审核前的手语资源字段值，实际内容、审核或手语字段变化仍拒绝通过。列表若已推进到更高版本，保留最新项并标记本次核对版本。未知结果及连续核对失败锁定普通保存、新建、编辑、审核和关闭；409 保留草稿并读取最新供人工核对。所有操作都不改写原课堂冻结包或学生 A。

## 验收与构建

```powershell
Set-Location D:/AI/hand/cjj-course/platform/web
npm run typecheck
npm test                         # 132 项：保留 048C 的 131 项，048CR 新增课程并发复现 1 项
npm run build                    # 默认 Mock 构建
$env:VITE_CLASSROOM_MODE='persistent-development'
npm run build                    # 持久化开发构建

$env:PLAYWRIGHT_MODULE='file:///C:/Users/wopgg/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs'
node tests/browser-smoke.ts       # 原 Mock 双端回归，自建 Mock/Vite/Edge
node tests/browser-persistent.ts  # 自建 045 PG/API + Vite/Edge 持久化验收
node tests/browser-quiz-editor.ts # 048A 小测内容双标签、原请求重试及真实 409 验收
node tests/browser-term-editor.ts # 048BR 多来源、直接列表审核恢复、PATCH 恢复及 Mock 只读验收
node tests/browser-course-lesson-editor.ts # 048C/048CR 课程并发改名、课次编辑、恢复、刷新及 Mock 只读验收
```

浏览器脚本需要本机 Playwright 与 Microsoft Edge，按本机路径修改 `PLAYWRIGHT_MODULE`，不新增应用依赖。Node 脚本使用本机 Node 26 原生 TypeScript 支持。三个脚本都在 `finally` 清理自己启动的服务和浏览器；持久化辅助脚本只读 import 045 `Demo`，不修改 server，不打印 DSN/密码。

Mock 证据为 `test-results/browser-evidence.json` 与 `031-*.png`。持久化证据为 `test-results/persistent-browser-evidence.json`、`persistent-browser-cleanup.json` 与 `046-*.png`，覆盖真实 UUID、双端开始/翻页/发布 B/刷新 B/关闭 A、冻结上下文反馈、教师 PATCH→GET、API 重启恢复、幂等重放、桌面/390 窄屏、无 pageerror 和无横向溢出。正常 HTTP 不拦截或伪造；Mock 断网是明确的 offline 注入，持久化脚本只受控重启自己的 API。

048AR3 小测证据为 `test-results/quiz-editor-048AR3-browser-evidence.json`、`quiz-editor-048AR3-browser-cleanup.json` 与 `048AR3-*.png`。脚本复用自建 045 Demo。第一次 POST 真实返回 201 后通过测试层扣留响应；原键重放回收真实 201。测试层随后对同一指定版本 GET 注入 500 和 503，核对两次失败期间普通保存仍锁定，已知成功后的恢复只有 GET。最终独立检查课次版本仅增加一次、真实列表只有一条新建记录。保留活动发布隔离、明确发布新版本、刷新持久化、PATCH 中断及原请求重试、真实外部 PATCH 引起的 409。正常业务响应不伪造。

048BR 术语证据为 `test-results/term-editor-048BR-browser-evidence.json`、`term-editor-048BR-browser-cleanup.json` 与 `048BR-*.png`。脚本使用自建 045 Demo 的真实课程/术语 API 和 Edge：新建按第 2 页、第 1 页提交两条来源，后端排序后精确 GET v1 仍核对成功；编辑已有冻结引用得到待审核 v2。关闭草稿后从列表直接审核，真实提交 v3 后扣留响应，工作区恢复原键重放，再向指定 GET 注入一次 503，最后只读恢复；记录两次审核 POST、两次精确 GET、相同正文/If-Match/幂等键及仅新增一个版本。另保留真实已提交 PATCH 的响应扣留、原键重放、指定 GET 503 与只读恢复。课堂冻结包与学生 A 始终保持原 ID/v1/解释，Mock 双布局只读、桌面/390 无横向溢出、pageerror 和自有 API/PG 清理一并记录。

048C/048CR 课程课次证据为 `test-results/course-lesson-editor-048C-browser-evidence.json`、`course-lesson-editor-048C-browser-cleanup.json` 与 `048C-*.png`。真实 Edge/PostgreSQL 流程覆盖课程改名、当前授课课次编辑、新建响应扣留后的原键重放、当前 GET 503 后的只读恢复，以及另一课次编辑和刷新持久化。创建总计两次 POST、两次当前 GET，只产生一个课次且父课程只增加一个版本；课堂课次 ID、deck、术语包和状态不变。048CR 新增课程并发改名：页面保留 v2 草稿，独立请求推进到 v3；页面以 `If-Match: "2"` 保存收到真实 409，独立 GET 确认另一窗口名称未被覆盖；教师明确重读 v3 后再保存成功。`048C-D-course-concurrent-conflict-{1280,390}.png` 记录冲突草稿、原基线和最新课程。另记录 Mock 只读、桌面/390 布局、空 pageerror 和自有 API/PG/数据清理。

未实现生产登录/Cookie CSRF、真实授权部署、WS/worker、媒体/PPT 导入、作答评分与容量验收。前端测试和本机浏览器证据不代表这些生产能力。
