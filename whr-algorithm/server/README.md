# server —— 文字 → 手语 服务

**负责人：吴浩然**

> 这个目录对外只有一个东西：**一个 HTTP 接口**。
> 宿主（进杰的课程平台、礼靖的项目管理平台）调它，拿回一串能播的手语片段 + 一份可信度报告。

接口文档只有一份，以 [`../../contracts/api.md`](../../contracts/api.md) **v0.2** 为准。本文件只讲怎么跑、怎么验。

---

## 现在有什么

| 文件 | 是什么 |
|---|---|
| `mock_t2s.py` | **能跑的 mock**：零依赖，按契约 v0.2 返回，有动作就播、没有就降级并说明原因 |
| `media/<scene>/<GLOSS>.mp4` | 手语视频（第二资源，骨架优先） |
| `../player/samples/<GLOSS>.json` | 骨架动作（第一资源，由 `collect/export_skeleton.py` 产出） |
| `../host-demo/index.html` | **模拟宿主页**：一个假课程页面 + 手语开关，进杰接之前用它演练 |

一个进程同时提供三样东西：接口、静态资源（`/player/`、`/host-demo/`）、健康检查。
**页面和接口同源**，不用再单独起 `http.server`，也不会遇到跨域问题。

---

## 跑起来

```powershell
cd D:\handtransfer
.\.venv\Scripts\python.exe .\whr-algorithm\server\mock_t2s.py --port 8000
# 前端页面：http://127.0.0.1:8000/player/skeleton-demo.html
```

打开 <http://127.0.0.1:8000/host-demo/> —— 左边是模拟课程页，右边是手语面板。

自测：

```powershell
# 健康检查（signs_loaded 是词条数，assets 才是真能播的数量）
curl http://127.0.0.1:8000/v1/health

# 翻译一句
$body = @{ text = "点击提交按钮"; scene = "course" } | ConvertTo-Json
Invoke-RestMethod -Uri http://127.0.0.1:8000/v1/text-to-sign -Method Post `
  -ContentType "application/json; charset=utf-8" `
  -Body ([System.Text.Encoding]::UTF8.GetBytes($body))
```

> PowerShell 里别用 `curl -d "{\"text\":\"中文\"}"`——编码会把中文弄乱。

---

## 返回里每个字段什么意思（v0.2 新增标 ⭐）

- ⭐ `status` = `full` / `partial` / `empty`：**不是成功失败**，是"覆盖到什么程度"
- ⭐ `coverage` = 有动作的字数 / 总字数（旧的 `confidence` 保留兼容，下版删）
- ⭐ `counts` = 各类段数；`review_summary` = 这次用到的词条按审核等级计数
- ⭐ `segments[].asset` + `asset_type`（`skeleton` / `video`）：播放器据此选组件
- ⭐ `segments[].reason`：`no_asset`（词表有、动作没录）/ `unverified_vocabulary`（收了词但没可靠打法）/ `not_in_vocab`（词表没有）
- ⭐ `segments[].review_status`：`L0`–`L3`，见契约里的「可信度分级」

---

## 现在的行为（mock 阶段，必须知道）

- **词表 12 + 12 个词**，切词是"最长匹配"，没有任何语义
- **`status` 大概率是 `partial` 甚至 `empty`**：`player/samples/` 里目前只有 3 个自测动作（HELLO/THANKS/STOP），词表里的词还没有对应动作
- **`asset=null` 是常态**：播放器自动退成字幕卡，这是设计好的，不是 bug
- `fingerspell` 已从 v0.2 拿掉（渲染器没实现，不再假装有）
- 日志只记 `request_id`、`scene`、字数、耗时

---

## 下一步

1. 录 12 条动作 → `export_skeleton.py` 导出到 `player/samples/` → 对应段自动变 `mode=sign`
2. 词条的 `review_status` 从 L0 往 L1/L2 推（有出处才敢升级）
3. 把"最长匹配"换成"术语 + 复合词拆分 + 兜底"
4. 加缓存与并发（现在单进程 + 内存字典，5 个人够用）

---

## 不负责

识别（手语→文字）、界面、模型训练。**本期只做单向**。
