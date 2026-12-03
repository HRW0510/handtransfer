# 任务040A 课堂持久化REST闭环

日期：2026-11-04。模型GPT-6.1 Sol，effort High。工作目录D:/AI/hand/cjj-course。

你是课堂事务工程师。先git status，阅读审核010C、后端README、事务/ACL代码、测试seed、v1三设计及OpenAPI/事件schema、现有mock及shared消费语义。只完成本单并提交报告，不自行派单、接前端或部署。保留现有工作，不切分支、暂存提交推送。

## 目录及组合契约

只修改platform/server/app/classroom/**、platform/server/tests/classroom/**，新增platform/docs/完成报告-040A.md；公共core/identity/main/迁移/依赖/spec/web/mock均只读。tests目录可自行建立，不改公共conftest或seed，复用db fixture、在局部fixture创建需要的数据。schema问题报告PM。

classroom/index或router模块提供 `create_router(database, identity)`，返回FastAPI APIRouter，路径前缀/api/classroom/v1。database为既有Database；identity为既有IdentityAdapter。逐请求用identity.authenticate(request.headers)取actor，再实际数据库ACL；不能信任客户端自报role。测试用create_app(Settings(...))后include_router组合，生产默认拒绝身份保持不变，不改主main。

## 交付

实现OpenAPI中课堂原子创建、snapshot、冻结deck/pack/page、已存小测读取、当前字幕及历史授权读取、events游标读取、start/page/publish/close/end。课程/课次等通用内容由050A负责，反馈070后派。此单不实现WS/worker/真实字幕供应方。

创建课堂从显式deck/页/term_refs具体版本生成完整冻结包，seq/version0；审核/收录、ready非空deck、页/region/quote来源与归属校验齐全，空包合法。不依赖050A是否完成，可用局部虚构seed。选版本冻结，不隐式latest、不提供独立freeze。

写入必须执行鉴权→幂等重放→If-Match/CAS→状态/业务检查，完整复用execute_once、lock_classroom、append_event。缺头428、错误按既有Fault信封；method/path/body/原If-Match指纹不变。所有状态/事件/outbox/幂等同事务，end活动小测双事件原子提交；重复发布拒绝，同页无事件，ended不重开。term_usage按批准规则计算并持久化，每条事件含完整数组。

快照采用一致性读，JSON字段和安全整数对齐现有shared；只读事务不能调用FOR SHARE成员锁，须设计同事务只读ACL查询而不修改公共ACL，说明撤权语义。历史字幕正文按批准权限，学生不泄漏别人的反馈/可变草稿。events过期/超前/负数游标返回快照，排序/界限按规范；不把轮询当WS。

开发身份仅显式开发环境，生产Identity拒绝所有业务访问；不宣称生产Cookie/CSRF完成。不得添加通用绕过鉴权的测试HTTP写入接口，测试所需字幕由局部数据库fixture注入。

## 验收

隔离PG真实HTTP测试：创建冻结seq0/start1、跨课程页/未ready/pending来源拒绝、读权限与撤权、主线翻页发布关闭、join/恢复B与A、原键重放/异指纹/旧版本、并发两次发布只成功一次、end双事件原子且失败全回滚、重启后状态与幂等仍在。响应和事件用已批准schema验证，并与既有fixture/mock字段兼容。记录实际实现操作清单、没有实现的路径保持404。

完整运行原43项后端测试及新增tests/classroom测试、spec验证；数据库工具/启动若遇沙箱限制走正常批准流程，不跳过数据库验收。只清理自建进程/库/目录。报告函数入口、路由、事务/权限证据、测试数、未完成项和公共需求，状态待PM审核，完成后停止。
