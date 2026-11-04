# 031 · 统一现场课堂入口（本机 Mock）

React + TypeScript + Vite。默认根入口按 `user` 加载已验收的 StudentClassroom（A/B）或 TeacherClassroom（C/D）。身份选择器是本机虚构身份驱动，不能当生产登录。只连接本机 Mock，不使用真实用户数据。

## 启动顺序

仓库根第一个 PowerShell：

```powershell
python -B platform/mock/server.py --port 8765
```

第二个 PowerShell：

```powershell
cd D:/AI/hand/cjj-course/platform/web
npm ci --cache .npm-cache
npm run dev
```

默认开发服务只监听 127.0.0.1:5173，端口占用即失败；不要重置或关闭他人正在使用的 Mock。

| 入口 | URL |
| --- | --- |
| 教师根入口 C/D | http://127.0.0.1:5173/?user=teacher-demo&classroom=class-demo |
| 学生根入口 A/B | http://127.0.0.1:5173/?user=student-demo&classroom=class-demo |
| 第二学生 | http://127.0.0.1:5173/?user=student-peer&classroom=class-demo |
| 020 独立预览 | http://127.0.0.1:5173/src/student/preview.html |
| 030 独立预览 | http://127.0.0.1:5173/src/teacher/preview.html |

两个标签分别打开教师与学生根URL。教师开始、翻页、发布小测，学生自动进入B；刷新仍B；教师结束小测后回A；再次发布不沿用上一发布勾选。学生打开“课堂反馈”，选术语与字幕后提交；教师进入“D 准备与修订 → 课后修订”，填写处理说明、确认处理，再刷新核对已处理。暂停自建Mock可观察恢复状态；恢复后点重新同步。class-empty 展示空术语包。

## 生命周期与角色接线

App模块唯一 ClassroomController，根effect负责connect/disconnect，子组件只接收controller。身份/课堂改变时切换代次，立即隐藏旧作用域并重建页面；共享层取消旧请求，两端已有代次保护。根只显示选中角色的页面导航，学生不展示教师操作。参数写回本标签URL，刷新恢复；不使用localStorage或BroadcastChannel同步身份与课堂事实，事实仅来自HTTP快照/事件。

旧演示壳业务内容已移除。根CSS只重置body margin并修饰classroom-root前缀的工具栏；两端自身样式负责布局。加载、错误、未开始、已结束与恢复状态沿用已验收组件。恢复时旧快照仅供参考，学生暂停展示B。

## 验收与构建

```powershell
npm run typecheck
npm test
npm run build
$env:PLAYWRIGHT_MODULE='file:///C:/Users/wopgg/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright/index.mjs'
node tests/browser-smoke.ts
```

浏览器脚本需要本机已安装Playwright与Microsoft Edge；按本机路径修改PLAYWRIGHT_MODULE，不新增应用依赖。Node脚本需原生TypeScript支持（本机Node 26）。单元/HTTP集成测试共43项。集成测试与Edge脚本自建随机端口Python Mock和Vite，仅关闭自建服务，不reset已有用户服务。

更新后的 `tests/browser-smoke.ts` 把旧根壳选择器映射至新页面实际行为：student-quiz/student-mode、小测版本选择、反馈抽屉、教师D反馈处理；旧壳模拟字幕按钮改由明确的Mock simulate API驱动。正常业务HTTP完全直连真实自建Mock，网络故障通过浏览器offline制造，不伪造响应。覆盖根双标签角色、开始/翻页/发布/刷新/关闭、新publication隔离、反馈上下文与处理复读、断网恢复、身份/课堂清理、桌面/390窄屏A/B/C/D及无pageerror。截图 `test-results/031-*.png` 和JSON `test-results/browser-evidence.json` 为忽略的本地证据。020/030原自带脚本未修改；其中对端的旧根选择器需由页面owner后续迁移，统一双端验收以本脚本为准。

默认build为三入口：`dist/index.html`及`dist/src/student/preview.html`、`dist/src/teacher/preview.html`。根真实引用两端组件与CSS，不是只构建旧壳。浏览器脚本另启动静态dist预览及自建Mock代理，验证产物根两端与独立预览可访问。

**静态产物仍需要同源API反向代理**：`/api/classroom/v1`、`/mock`、`/health`须指向Mock/实际后端。Vite开发代理不是生产网关。脚本的静态预览仅用于本机验证，本单不部署。

## 共享接口与边界

`src/shared/index.ts` 提供类型、验证、API、归约器、传输及控制器。组件通过 `controller.api` 读取冻结course/lesson/deck/termPack/quizzes；控制/反馈采用prepare → execute并带版本及幂等键。教师反馈PATCH成功后GET核实。不在根新增业务读写或第二条连接。

使用虚构X-Mock-User，权限由Mock验证。HTTP轮询默认每秒一次，恢复含退避；无WS/真实订阅屏障。Mock数据仅存内存，重启丢失反馈和幂等记录，结束后不能重开。请为新演示启动自己的服务，不随意reset他人服务。

目前支持冻结课件文本、术语、字幕及手语资源状态、课堂控制、小测展示与本页内存勾选、真实Mock反馈处理。D上传/解析/CRUD/编辑保存、真实媒体、作答评分/正确率、生产认证/CSRF/权限撤销、数据库持久化、隐私策略、真实跨设备/读屏/触屏及生产网络性能尚未实现或验收。43项测试不代表这些生产能力。
