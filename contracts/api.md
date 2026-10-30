# sign-bridge · 文字→手语 接口契约 v0.1

> 状态：**草案，2026-10-30 起冻结字段名**。改字段必须两方 approve。
> 服务方向：**单向**，只做「文字 → 手语」。手语 → 文字**不在本期范围**。

## 一句话

宿主平台（课程平台、项目管理平台）把**文字**丢过来，拿回**一串可直接播放的手语片段**。
宿主不需要知道手语是怎么做的，只需要一个开关和一个播放器。

```
宿主页面                          吴浩然的层
────────────────────            ─────────────────────
用户点「手语」开关  ──POST──▶  /v1/text-to-sign
                              ├ 切句
                              ├ 术语匹配（scene 词表）
                              ├ 有手语视频 → sign
                              ├ 没有       → fingerspell / subtitle
                              └ 回 segments[]
显示播放器        ◀──200────  segments + confidence + degraded
```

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
| `scene` | string | ✅ | `course`（课程平台）/ `pm`（项目管理平台）。决定用哪套术语表与视频目录 |
| `max_segment_sec` | number | ❌ | 单段时长上限，默认 6 秒。超了就切段 |
| `request_id` | string | ❌ | 幂等键；相同键 5 分钟内返回同一结果（走缓存） |

**响应（200）**

```json
{
  "ok": true,
  "request_id": "pm-0001",
  "scene": "pm",
  "segments": [
    {
      "text": "点击提交按钮",
      "mode": "sign",
      "gloss": ["CLICK", "SUBMIT"],
      "media": "/media/pm/SUBMIT.mp4",
      "duration": 1.8
    },
    {
      "text": "系统会生成",
      "mode": "subtitle",
      "gloss": [],
      "media": null,
      "duration": 1.5
    },
    {
      "text": "一份缺陷报告",
      "mode": "sign",
      "gloss": ["BUG", "REPORT"],
      "media": "/media/pm/BUG_REPORT.mp4",
      "duration": 2.4
    }
  ],
  "confidence": 0.72,
  "degraded": true,
  "elapsed_ms": 38
}
```

| 字段 | 类型 | 说明 |
|---|---|---|
| `ok` | bool | 请求被正确处理。`ok=false` 时看 `error` |
| `segments[]` | array | **按顺序播放**，空数组表示这段文字没有可播内容 |
| `segments[].text` | string | 这一段的原文（宿主可直接拿来做字幕） |
| `segments[].mode` | `sign` \| `fingerspell` \| `subtitle` | 见下方降级链 |
| `segments[].gloss` | string[] | 命中的术语（大写概念标签），没命中为 `[]` |
| `segments[].media` | string \| null | 相对 URL；`mode=subtitle` 时必为 `null` |
| `segments[].duration` | number | 预计播放秒数（宿主用它排时间轴、做进度条） |
| `confidence` | float | 整体覆盖度 = 命中词字数 / 总字数 |
| `degraded` | bool | **任何一段不是 `sign` 就为 true** |
| `elapsed_ms` | number | 服务端耗时，宿主可上报 |

### 降级链（必须按这个顺序）

```
sign        术语表命中 + 有视频
  ↓
fingerspell 术语表命中但没有视频（或视频没录）→ 播放器显示指语示意图 + 大字
  ↓
subtitle    完全没命中 → 只显示文字，由宿主决定是否加"该词暂无手语"
```

**铁律：任何一段降级，`degraded` 必须为 true，宿主界面上必须可见。**
不许悄悄降级——这是"诚实"的唯一技术保证。

### 错误

| HTTP | `error.code` | 何时 | 宿主怎么办 |
|---|---|---|---|
| 400 | `bad_request` | 缺 `text` / `scene` 非法 / 超长 | 记日志，原文照常显示 |
| 422 | `empty_text` | 全是空白或只有标点 | 直接忽略 |
| 503 | `model_loading` | 服务刚启动在预热 | 重试 1 次，仍失败就当开关不存在 |
| 500 | `internal` | 其他 | 降级为"关闭手语"，**不许阻塞宿主业务** |

错误响应体：

```json
{ "ok": false, "error": { "code": "bad_request", "message": "scene 必须是 course 或 pm" } }
```

### `GET /v1/health`

```json
{ "ok": true, "version": "0.1.0", "scenes": ["course", "pm"], "signs_loaded": 43, "media_ok": 12 }
```

## 约束（写死，别商量）

1. **单向**。没有 `/v1/sign-to-text`，别预留，别在 UI 上画箭头。
2. **不生成**。返回的都是**预先录好的视频片段**，不是模型生成的动画。对外只能说"术语级检索拼接"。
3. **不阻塞**。宿主调不到服务时，页面必须像没装这个开关一样正常工作。
4. **延迟预算**：P95 ≤ 300ms（不含视频加载）。超过就说明索引没做好。
5. **无状态**。服务端不保存宿主的文本内容；日志只记 `request_id`、`scene`、字数、耗时。

## 播放器组件的约定

宿主只做两件事：`new SignPlayer(el)` + `player.play(segments)`。组件自己负责：

- 顺序播放、预加载下一段
- 视频 404 自动退到 `fingerspell`/`subtitle` 卡片
- 播完触发 `onend`，宿主恢复原流程

组件源码：`whr-algorithm/player/sign-player.js`（无依赖，单文件）。

## 待定（下个版本再说）

- 多段合并播放（现在一段一个 `<video>`，段间有 ~100ms 空隙）
- 术语表热更新（现在重启服务生效）
- 缓存策略（现在按 `request_id`，后续按文本哈希）
