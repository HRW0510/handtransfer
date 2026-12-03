# 课堂HTTP Mock（任务001，待项目经理审核）

Python 3.9+标准库，无第三方依赖、无安装步骤；已在Python 3.9.13验证。所有数据虚构，内存状态重启丢失。只绑定127.0.0.1，默认8765，禁止转发到公网或接入真实用户数据。

在 D:/AI/hand/cjj-course 下执行：

```powershell
python -B platform/mock/server.py --port 8765
Invoke-RestMethod http://127.0.0.1:8765/health
python -B -m unittest discover -s platform/mock -v
```

测试自动启动127.0.0.1随机端口服务，每个test独立初始化并关闭，无需预先启动服务。Ctrl+C停止手动服务。

虚构身份选择器是请求头 `X-Mock-User`，服务端查固定用户表和成员表，忽略客户端自报角色。teacher-demo为所有者教师；student-demo/student-peer为授权学生；student-other为无权学生；teacher-other为课程成员教师但非课堂所有者，不能控制。缺失或未知身份401，无权限403，越界资源404。该头可被任意本机调用者选择，完全不是生产认证/登录/CSRF方案。

```powershell
$mockHeaders = @{'X-Mock-User'='teacher-demo'}
Invoke-RestMethod http://127.0.0.1:8765/api/classroom/v1/classrooms/class-demo/snapshot -Headers $mockHeaders
$mockHeaders['Idempotency-Key']='start-demo'
$mockHeaders['If-Match']='"0"'
Invoke-RestMethod http://127.0.0.1:8765/api/classroom/v1/classrooms/class-demo/start -Method Post -Headers $mockHeaders -ContentType application/json -Body '{}'
Invoke-RestMethod http://127.0.0.1:8765/mock/reset -Method Post -Headers @{'X-Mock-User'='teacher-demo'}
```

独立 `/mock/reset` 仅所有者教师可调用，清空反馈/幂等/日志并恢复fixture，不需要控制版本头。健康检查公开，其他数据读取全部鉴权。控制和反馈写需要Idempotency-Key、If-Match双引号整数。反馈提交使用课堂版本，反馈处理使用反馈版本。成功幂等记录至重置/退出，重放优先于当前版本检查。

相对 `/api/classroom/v1` 的实际接口：

| Method | 路径 |
|---|---|
| GET | /courses；/courses/course-demo；/courses/course-demo/lessons；/lessons/lesson-demo |
| GET | /classrooms/{id}/snapshot、term-pack、deck、ppt-pages/{page_id}、quizzes、captions、feedback |
| POST | /classrooms/{id}/start、page、quizzes/publish、quizzes/close、end |
| POST | /classrooms/{id}/feedback |
| PATCH | /feedback/{id} |
| GET | /classrooms/{id}/events?after_seq=N |
| POST | /classrooms/{id}/simulate/caption、simulate/sign |

fixture有class-demo（未开始）及class-empty（已开始、空包）。初始课堂已原子冻结，不提供创建、独立freeze或内容CRUD。page请求 `{ppt_page_id}`；publish `{quiz_id,quiz_version}`；close `{publication_id}`；start/end `{}`。完整请求见test_acceptance.py及契约。

caption注入 `{id?,text,ppt_page_id?,term_refs?:[{term_id,term_version}]}`。省略id始终追加新段，生成 `caption-auto-N`；分配器跳过全部fixture字幕ID（包括非初始场景）和本次运行已使用的显式/自动ID，直至reset。ID作为不透明标识使用，不依赖编号或隐含的caption-demo。显式非空字符串id在本课堂未使用时创建新段，text_version/version均为1；已有id只修订该段，两个版本均递增，其他字幕不变，旧sign立即清空并重置pending。显式null、空串或非字符串返回422 VALIDATION_ERROR。控制响应结构不变，使用快照captions或对应事件payload.caption取得实际ID；测试中的固定ID均须显式传入。

字幕历史text_version仍可用于本课堂反馈；原幂等键及原请求（含If-Match）重放返回原响应，不分配新ID、不追加段或事件。sign注入 `{caption_id,text_version,sign:{status,source_text_version,resource_id,resource_version,error_code}}`；旧文本回调409 STALE_TEXT，available必须有资源ID和版本。这是本地故障驱动，未调用真实ASR或手语服务。

事件GET在锁内返回有限重放批次；超前/负数游标返回快照。没有真实WS、持续推送、握手/Origin验证、订阅注册屏障或网络退避。reducer.Consumer.receive(event,generation)、snapshot(state,generation)是传输无关入口，未来WS适配器可调用；连接管理器须递增generation，旧代次丢弃。

普通乱序缓存等待缺口，needs_snapshot提示恢复，缺失事件补齐后可连续应用并清除提示。同seq不同event_id（包含已应用或缓冲的seq）、非法seq/version或version不等于seq触发持续强制恢复：needs_snapshot保持true，普通增量停止应用，后续合法事件也不能清除。事件seq必须为正整数，version须为相同整数（不接受bool/浮点/字符串），event_id须为非空字符串。仅同课堂、当前连接代次、字段完整且version=last_seq为整数、不倒退于已应用游标及版本的快照可解除阻断；快照可等于当前游标，也可更前进。接受后清空旧缓冲及去重记录，调用方从快照游标之后重放；拒绝的快照不改变任何恢复状态。当前日志、缓冲及字幕无生产容量/保留/分页实现。未实现上传、真实登录、数据库、评分、外部服务、浏览器UI集成或生产多端验证。

自动检查包含独立HTTP客户端共享状态及并发发布，但只能证明Mock HTTP行为；不代表真实多端课堂或WS联调完成。fixture主线与手语故障分支独立回放，不能把同seq不同分支事件混合。

任务001R回归在原14项基础上新增7项：三段追加/单段修订/历史反馈；显式与fixture ID避碰；追加及修订幂等重放；非法显式ID；已应用序号冲突与无效快照阻断；缓冲序号冲突；非法seq/version持续恢复。普通乱序补齐及原手语旧回调拒绝测试继续保留。状态为待项目经理审核。
