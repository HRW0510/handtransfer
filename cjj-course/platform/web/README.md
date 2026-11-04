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
- `quizzes` 与 `feedback` 逐页读取 `items/next_cursor`，游标原样 URL 编码且每个资源独立。重复游标、取消、异常格式都会报错；默认可见上限 1000 条，超过即明确报错，不把首页或截断结果冒充全量。
- 身份/课堂变化新建 controller 代次，取消旧读取并重建页面；反馈草稿和写重试对象不跨代次。快照/事件严格校验、事件缺口和持续冲突阻断保持原实现。
- 教师和学生仍通过同一 HTTP 快照/事件轮询读取同一后端状态。无 WS、生产认证、实际媒体、评分或新建/编辑/上传界面；原“待接入”按钮保留。
- 按任务边界未改学生/教师业务组件，其内部部分历史文案仍含“Mock”（例如成功提示和页脚）。根工具栏及实际请求头才是本单模式事实；文案统一需页面 owner 后续处理，不代表数据回退到 Mock。

## 验收与构建

```powershell
Set-Location D:/AI/hand/cjj-course/platform/web
npm run typecheck
npm test                         # 57 项：原 43 + 046 新增 14
npm run build                    # 默认 Mock 构建
$env:VITE_CLASSROOM_MODE='persistent-development'
npm run build                    # 持久化开发构建

$env:PLAYWRIGHT_MODULE='file:///C:/Users/wopgg/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs'
node tests/browser-smoke.ts       # 原 Mock 双端回归，自建 Mock/Vite/Edge
node tests/browser-persistent.ts  # 自建 045 PG/API + Vite/Edge 持久化验收
```

浏览器脚本需要本机 Playwright 与 Microsoft Edge，按本机路径修改 `PLAYWRIGHT_MODULE`，不新增应用依赖。Node 脚本使用本机 Node 26 原生 TypeScript 支持。两个脚本都在 `finally` 清理自己启动的服务和浏览器；持久化辅助脚本只读 import 045 `Demo`，不修改 server，不打印 DSN/密码。

Mock 证据为 `test-results/browser-evidence.json` 与 `031-*.png`。持久化证据为 `test-results/persistent-browser-evidence.json`、`persistent-browser-cleanup.json` 与 `046-*.png`，覆盖真实 UUID、双端开始/翻页/发布 B/刷新 B/关闭 A、冻结上下文反馈、教师 PATCH→GET、API 重启恢复、幂等重放、桌面/390 窄屏、无 pageerror 和无横向溢出。正常 HTTP 不拦截或伪造；Mock 断网是明确的 offline 注入，持久化脚本只受控重启自己的 API。

未实现生产登录/Cookie CSRF、真实授权部署、WS/worker、媒体/PPT 导入、作答评分与容量验收。57 项测试和本机浏览器证据不代表这些生产能力。
