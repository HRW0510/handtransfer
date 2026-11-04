# 任务050A 课次与小测内容CRUD

日期：2026-11-04。模型Kimi-K3.1-Pro，建议effort high（平台不支持则默认并记录）。工作目录D:/AI/hand/cjj-course。

你是内容后端工程师。先git status保护已有工作，读审核010C、server README及core事务/ACL/身份、三份v1设计/OpenAPI、现有测试seed。只做明确的内容CRUD，不改课堂模块或猜测新契约，完成报告后停止。

## 范围与接口

仅修改platform/server/app/content/**、platform/server/tests/content/**，新增platform/docs/完成报告-050A.md。不改core/identity/main/migrations/依赖/锁文件/spec/课堂目录/web/mock，不切分支、暂存提交推送。复用db fixture，在局部fixture建数据，不改公共conftest/seed。

提供 `create_router(database, identity)` 返回FastAPI APIRouter，前缀/api/classroom/v1；入参是既有Database和IdentityAdapter。测试通过既有create_app工厂生成app后include_router，不改主main。逐请求身份来自identity.authenticate(request.headers)，再查数据库ACL；显式开发身份仅用于隔离虚构测试，生产默认拒绝不变。

只实现以下现有OpenAPI操作：

- GET /courses；GET/PATCH /courses/{id}
- GET/POST /courses/{id}/lessons；GET/PATCH /lessons/{id}
- GET/POST /lessons/{id}/quizzes；GET/PATCH /quizzes/{id}

共11项operation。课程创建/建课能力政策未定，本单不实现POST /courses。术语CRUD/审核合并、PPT导入、课堂冻结、反馈和评分均不在本单范围，不扩展接口。

## 规则

按OpenAPI请求/响应/schema、权限、If-Match对象及错误精确实现。GET课程/课次按成员资格，内容写和小测草稿/历史预览按owner权限。列表有稳定游标及limit，非法/跨筛选游标拒绝。不要泄漏无权课程存在性。

鉴权→幂等→版本→业务校验。创建课次递增course父版本，创建小测递增lesson父版本；PATCH按本资源版本，响应字段符合规范。复用execute_once，同一事务包含业务和幂等结果；重复键原请求状态变化后重放原结果，异指纹409，不能先比较当前版本再查幂等。

小测主表指向不可变版本，PATCH追加新版本而非UPDATE历史；GET?version=N读指定版本、无version取当前。steps ID唯一，关联页必须同课次，错误页引用422。已发布content_snapshot不得因编辑变化；此单可用局部seed建立publication验证，不依赖040A实现。小测不包含答案、评分和正确率。

请求字段、长度、空PATCH、未知字段、分页及版本均按spec校验，不修改spec去迎合实现。若规范未覆盖或公共ACL不适合只读事务，按既有数据库模型局部实现必要查询并记录；跨模块设计问题交PM，不改公共文件。

## 验证与报告

用隔离PostgreSQL真实HTTP测试，不用字典替代DB：成员/owner/无权读写、撤权、创建父版本递增、精确版本读取、并发编辑一成功一409、同键重放/异指纹/旧版本、跨课次页拒绝、重复step拒绝、历史版本和publication不被新编辑修改、失败业务与幂等记录全回滚。所有响应通过对应OpenAPI schema检查。

运行原43项后端回归和新增content测试、完整spec验证。040A并行测试可能新增数量，报告区分本单新增与全量。只启动清理自己创建的随机端口/库/进程，权限失败走正常批准流程，不绕过或吞掉失败。报告路由清单、字段/事务/权限策略、真实测试结果、未完成/公共需求，状态待PM审核后停止。
