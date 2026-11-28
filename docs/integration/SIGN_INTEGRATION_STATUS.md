# SignCore 统一接入 V0.1 · 2026-11-26

| 项目 | 交付状态与证据 |
|---|---|
| 代码基线 | Git 仓库 D:/handtransfer，开发工作区 C:/Users/whr/handtransfer-dev，dev/v02-ui-stage 基线 a8cd56e。本批新增服务、嵌入页面、包装组件与文档。测试运行在包含此前三处工作区修复的开发区。 |
| 原服务 | Python 标准库 HTTP、CSV 词表最长匹配、按 term_id/gloss 查资源、MmsBridge 生成带 lead/sign/missing/tail 的 MMS CSV。Blender 4.2.23 以子进程运行 DFKI main.py，读取词典并导出 preview JSON。原生 ES module 使用 Three.js、Gloria GLB 和逐帧骨骼轨道。两个旧 POST 路由均做过正向请求。 |
| 主机目录 | cjj-course/terminal 的 API、页面、组件位置是占位目录。clj-pm 主要是管理说明和模板。开发区有 host-demo/course.html 可运行演示。真实宿主的框架版本、页面路由和编译命令待两位同学提供。 |
| 后端新增 | /api/sign/v1 的同步生成、持久内容查询、状态与健康检查。业务 ID 只供宿主关联。SQLite 清单位于 state-dir，缓存与服务重启共用。 |
| 播放器新增 | 共用服务 origin 的嵌入页面，复用 MmsSignPlayer.load/play/pause/resume/replay/seek/setSpeed 和 rowchange。跨域网页无需导入 Three.js。进度、字幕、错误为 iframe 内真实控件和事件。 |
| 课程结果 | `你好，谢谢。再见。`，HELLO、THANKS、GOODBYE，326 帧，30 fps，10.833 秒。跨端口宿主收到了 ready/play/pause/stop/ended，录得 canvas、播放时间及「你好」字幕。 |
| 任务结果 | `你好，请提交任务。` 的「你好」来自已有共用词，任务专用正文缺少动作，结果 partial。浏览器验证真实「你好」段及缺词提示。另一整句全缺词用例返回 empty、两项告警，读取原文。任务词库 12 个 gloss 与当前 13 项动作词典没有同名动作；扩充词汇需经审核的实际素材。 |
| 资源与错误 | HTTP 读回 GLB、preview、MMS CSV。无效文本 400、未知 ID 404 与浏览器错误回调已验证。模型加载失败由组件报告，合成故障、全屏、倍速及每类异常仍需更广的浏览器与故障验证。 |
| 测试边界 | 浏览器为本机 Edge，跨 origin 的两个端口。React TSX 由宿主编译，实际学生账号、两个正式宿主、其他电脑访问、语言可懂度与商用发布仍待验收。 |

## 联调材料

`SIGN_API.md` 提供本机与同网接法、启动命令、输入输出与错误。`SIGN_PLAYER.md` 提供 React 和纯 HTML 接法。`OPENAPI.yaml` 使用 YAML 1.2 可读取的 JSON 写法，可导入对应 OpenAPI 3.1 工具。`api-evidence.json` 保存实际请求/响应，`browser-evidence.json` 保存跨端口浏览器回调，`player-evidence.png` 为真实浏览器截图。

## 后续工作

同学 A 先接一个课时的知识点，验证暂停、切课与失败时阅读原文。同学 B 先接一项任务的两条步骤，验证步骤切换、缺词与文件提交的独立性。算法侧确认提供服务的地址和素材用途，维护版本化词典。异步作业、面部 NMM、生产环境授权、并发限额与真实宿主验收在后续范围。
