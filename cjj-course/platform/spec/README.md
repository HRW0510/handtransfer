# 010B spec 草案

2026-11-04，**全部待项目经理审核，非共享contracts，非已实现生产接口**。

- `openapi-v1.json`：OpenAPI 3.1.0，内部REST完整请求/响应、权限注解、错误和头；`x-mock-supported`表示当前操作子集。
- `events-v1.schema.json`：JSON Schema 2020-12，8种业务事件+1种快照传输消息，全部本地引用。
- `schema-v1.sql`：PostgreSQL 16建库草案，未执行，禁止对现有用户库试跑。
- `validate_spec.py`：只读验证器，根目录执行 `python -B platform/spec/validate_spec.py`。使用本机已安装jsonschema；若无该库则明确失败，不退化成仅JSON解析。可选openapi_spec_validator存在时额外跑完整OpenAPI验证，否则如实打印未运行。

验证范围：JSON解析/本地引用、JSON Schema元模式、operationId/路径参数/权限注解/头和错误结构、fixture全部业务事件和快照及核心实体、负例、既有reducer的重复/乱序/缺口恢复。跨字段相等由脚本专门检查fixture，不能据此推导服务已实现；不含SQL执行或生产WS。脚本不安装依赖、不联网、不改Mock/fixture、不访问数据库。所有示例使用既有虚构fixture。

配套三份设计及完成报告见 `../docs/现场课堂架构设计-v1.md`、`现场课堂接口设计-v1.md`、`现场课堂数据库设计-v1.md`、`完成报告-010B.md`。真实身份、成员政策、外部协议、容量与保留期仍待PM决策。
