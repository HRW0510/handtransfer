# handtransfer · 文字→手语 接口契约 v0.2

> 状态：**草案，2026-10-30 冻结 v0.1 字段名；2026-11-01 升 v0.2（只增不删）**。改字段必须两方 approve。
> 服务方向：**单向**，只做「文字 → 手语」。手语 → 文字**不在本期范围**。

## 一句话

宿主平台（课程平台、项目管理平台）把**文字**丢过来，拿回**一串可直接播放的手语片段**，以及**这串片段有多可信**。

宿主不需要知道手语是怎么做的，只需要一个开关和一个播放器。

```
宿主页面                          吴浩然的层
────────────────────────────    ─────────────────────────
用户点「手语」开关  ──POST──▶  /v1/text-to-sign
                              ├ 切句
                              ├ 术语匹配（scene 词表）
                              ├ 有动作资源 → sign（骨架 / 视频）
                              ├ 没有       → subtitle（写明为什么）
                              └ 回 segments + status + review_summary
显示播放器        ◀──200────  segments
```

---

## 接口

### `POST /v1/text-to-sign`

**请求**

```json
{
  "text": "点击提交按钮，系统会生成一份缺陷报告",
  "scene": "course",
  "max_segment_sec": 6,
  "request_id": "可选，宿主自带的幂等键"
}
```

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `text` | string | ✅ | 1–2000 字。宿主负责把用户可见的那段文字原样送来，**不要自己截断** |
| `scene` | string | ✅ | `course` / `pm`。决定用哪套词表与动作目录 |
| `max_segment_sec` | number | ❌ | 单段时长上限，默认 6 秒。超了就切段 |
| `request_id` | string | ❌ | 幂等键；相同键 5 分钟内返回同一结果（走缓存） |

**响应（200）**

```json
{
  "ok": true,
  "schema": "t2s/0.2",
  "scene": "course",
  "status": "partial",
  "coverage": 0.42,
  "degraded": true,
  "counts": { "sign": 1, "subtitle": 2 },
  "review_summary": { "L0": 1, "L1": 0, "L2": 0, "L3": 0 },
  "segments": [
    {
      "text": "提交",
      "mode": "sign",
      "gloss": ["SUBMIT"],
      "asset": "/player/samples/SUBMIT.json",
      "asset_type": "skeleton",
      "duration": 1.2,
      "degraded": false,
      "reason": null,
      "review_status": "L0"
    },
    {
      "text": "按钮",
      "mode": "subtitle",
      "gloss": [],
      "asset": null,
      "asset_type": null,
      "duration": 1.2,
      "degraded": true,
      "reason": "not_in_vocab",
      "review_status": null
    }
  ],
  "elapsed_ms": 1.8
}
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `ok` | bool | 请求被正确处理。`false` 时看 `error` |
| `schema` | string | 契约版本，当前 `t2s/0.2` |
| `status` | `full` \| `partial` \| `empty` | **不是成功/失败**，是"覆盖到什么程度"：全段都有动作 / 只是部分 / 一段都没有 |
| `coverage` | float | 覆盖度 = 有动作的字数 / 总字数。**不等于"翻译准确率"** |
| `counts` | object | 各类段的数量，宿主可直接显示"3 段有手语、2 段只有文字" |
| `review_summary` | object | 本次用到的词条按审核等级计数，见「可信度分级」 |
| `segments[]` | array | **按顺序播放**，空数组表示这段文字没有可播内容 |
| `segments[].text` | string | 这一段的原文（宿主可直接拿来做字幕） |
| `segments[].mode` | `sign` \| `subtitle` | 见下方降级链 |
| `segments[].gloss` | string[] | 命中的术语（大写概念标签），没命中为 `[]` |
| `segments[].asset` | string \| null | 相对 URL（JSON 或 mp4）；`mode=subtitle` 时必为 `null` |
| `segments[].asset_type` | `skeleton` \| `video` \| null | 资源类型，播放器据此选组件 |
| `segments[].duration` | number | 预计播放秒数（宿主用它排时间轴、做进度条） |
| `segments[].degraded` | bool | 这一段不是手语就为 true |
| `segments[].reason` | string \| null | 降级原因：`not_in_vocab` / `no_asset` / `unverified_vocabulary` |
| `segments[].review_status` | `L0`..`L3` \| null | 这个词条的审核等级，没命中为 `null` |
| `segments[].nmm` | string[] \| 缺省 | 该句的非手动标记，按句判定后挂到句内每一段，见下方「非手动标记」 |
| `nmm` | string[] | 整句的标记并集，播放器可一次性拿到；为空数组表示无标记 |
| `degraded` | bool | 任何一段 `degraded=true` 就为 true |
| `elapsed_ms` | number | 服务端耗时，宿主可上报 |

### 降级链（必须按这个顺序）

```
sign        术语表命中 + 有动作资源（骨架 JSON 优先，其次视频）
  ↓
subtitle    三种情况都落到这里，但 reason 不同：
            no_asset             词表里有，但动作还没录
            unverified_vocabulary 词表里收了词，但没有可靠打法（gloss 为空）
            not_in_vocab         词表里根本没有
```

`fingerspell`（指语）**在 v0.1 里出现过，v0.2 起标记为预留**：渲染器尚未实现，服务端不再返回该值。

**铁律：任何一段降级，`degraded` 必须为 true，宿主界面上必须可见，且 `reason` 要能解释给用户听。**

不许悄悄降级——这是"诚实"的唯一技术保证。

### 非手动标记（nmm，v0.2 增量）

手语里疑问、否定、程度不只靠手，还靠眉、头、嘴。关键点里没有这些参数，所以由**句式规则**在服务端判出来，随片段下发：

| 标记 | 触发（当前规则） | 渲染 |
|---|---|---|
| `brow_up` | 句末 `？`/`?`，或含 `吗`/`呢` | 双眉抬高 |
| `head_tilt` | 含 `为什么`/`怎么`/`哪`/`谁`/`多少` | 头部固定倾斜 |
| `head_shake` | 含 `不`/`没`/`别`/`未`/`无` | 头部左右摆动 |
| `mouth_open` | 含 `很`/`非常`/`太`/`特别` | 嘴部张开 |

**口径（对材料与答辩一致）**：这是*规则驱动的示意性表情*，用来让疑问句和否定句在动作上可区分；它**不是**从数据里学出来的 NMM 语义建模，语法依据仍需聋人用户验证。规则表在 `whr-algorithm/server/mock_t2s.py::rule_nmm()`，客户端同规则实现在 `whr-algorithm/player/skeleton-demo.html::ruleNmm()`，两边必须同步改。

`nmm` 缺失时播放器按"无标记"处理，不影响老宿主。

### `GET /v1/health`

```json
{
  "ok": true,
  "version": "0.2.0",
  "schema": "t2s/0.2",
  "scenes": ["course", "pm"],
  "signs_loaded": { "course": 12, "pm": 12 },
  "assets": { "skeleton": 3, "video": 0 }
}
```

`assets` 是**真的能播的数量**，不是词条数。宿主联调时先看这个，别拿 `signs_loaded` 当可用数。

### 错误

| HTTP | `error.code` | 何时 | 宿主怎么办 |
|---|---|---|---|
| 400 | `bad_request` | 缺 `text` / `scene` 非法 / 超长 | 记日志，原文照常显示 |
| 422 | `empty_text` | 全是空白或只有标点 | 直接忽略 |
| 503 | `model_loading` | 服务刚启动在预热 | 重试 1 次，仍失败就当开关不存在 |
| 500 | `internal` | 其他 | 降级为"关闭手语"，**不许阻塞宿主业务** |

```json
{ "ok": false, "error": { "code": "bad_request", "message": "scene 必须是 course 或 pm" } }
```

---

## 可信度分级（词条的 `review_status`）

| 等级 | 含义 | 谁能做 |
|---|---|---|
| `L0` | 自录占位，只用于验证链路（摄像头→关键点→动画） | 我们 |
| `L1` | 有文献来源可追溯（照《国家通用手语常用词表》核对过打法） | 我们 + 查证 |
| `L2` | 校内手语社 / 特教专业学生审核过 | 外部 |
| `L3` | 聋人母语者验证过理解 | 外部（当前没有渠道） |

**对外口径：演示时只说"其中 N 条达到 L1/L2"，绝不说"实现了手语翻译"。**

---

## 约束（写死，别商量）

1. **单向**。没有 `/v1/sign-to-text`，别预留，别在 UI 上画箭头。
2. **不生成**。返回的都是**预先采集的动作片段**（骨架关键点或视频），不是模型实时生成的动画。对外只能说"术语级检索拼接"。
3. **不阻塞**。宿主调不到服务时，页面必须像没装这个开关一样正常工作。
4. **延迟预算**：P95 ≤ 300ms，**只算**切词 + 检索 + 策略判定；动画下载、解码、播放时长**单独统计**，不等播完才返回。
5. **无状态**。服务端不保存宿主的文本内容；日志只记 `request_id`、`scene`、字数、耗时。
6. **可解释**。每一段降级都要有 `reason`；宿主必须能把原因展示给用户（或至少打日志）。

## 播放器组件的约定

宿主只做两件事：

```js
const p = new SkeletonPlayer(canvas);   // 或 VideoPlayer
await p.load(seg.asset);
p.play({ loop: false, speed: 1 });
```

组件自己负责：

- 顺序播放、预加载下一段
- `asset` 404 自动退成 `subtitle` 卡片
- 播完触发回调，宿主恢复原流程

组件源码：`whr-algorithm/player/skeleton-player.js`（骨架）、`whr-algorithm/player/sign-player.js`（视频），均无依赖、单文件。

## 待定（下个版本再说）

- 多段之间的过渡（现在是硬切，段间有 ~100ms 空隙）
- 术语表热更新（现在重启服务生效）
- 缓存策略（现在按 `request_id`，后续按文本哈希）
- 指语（`fingerspell`）渲染
