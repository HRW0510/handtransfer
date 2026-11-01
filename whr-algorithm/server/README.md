# server —— 文字 → 手语 服务

**负责人：吴浩然**

> 这个目录对外只有一个东西：**一个 HTTP 接口**。
> 宿主（进杰的课程平台、礼靖的项目管理平台）调它，拿回一串能播的手语片段。

接口文档只有一份，以 [`../../contracts/api.md`](../../contracts/api.md) 为准。本文件只讲怎么跑。

---

## 现在有什么

| 文件 | 是什么 |
|---|---|
| `mock_t2s.py` | **能跑的 mock**：零依赖，按契约返回，有视频就播、没有就降级 |
| `media/<scene>/<GLOSS>.mp4` | 手语视频，按 gloss 命名（见 `media/README.md`） |

mock 的作用是**让别人不用等我**：进杰和礼靖今天就能接上看到界面，等真服务写好只改一个 URL。

---

## 跑起来

```powershell
cd D:\handtransfer
.\.venv\Scripts\python.exe .\whr-algorithm\server\mock_t2s.py
# 指定端口 / 让同网段手机访问
.\.venv\Scripts\python.exe .\whr-algorithm\server\mock_t2s.py --port 8000 --host 0.0.0.0
```

自测：

```powershell
# 健康检查（看两个场景各加载了多少词）
curl http://127.0.0.1:8000/v1/health

# 翻译一句
$body = @{ text = "点击提交按钮"; scene = "course" } | ConvertTo-Json
Invoke-RestMethod -Uri http://127.0.0.1:8000/v1/text-to-sign -Method Post `
  -ContentType "application/json; charset=utf-8" `
  -Body ([System.Text.Encoding]::UTF8.GetBytes($body))
```

> PowerShell 里别用 `curl -d "{\"text\":\"中文\"}"`——编码会把中文弄乱。

---

## 现在的行为（mock 阶段，必须知道）

- **词表只有 12 个词**（`course` 与 `pm` 各 12 个），切词用的是"最长匹配"
- **几乎全部会降级**：`media/course/` 里还没有视频，命中的术语返回 `mode=fingerspell`
- **`media=null` 是常态**：播放器自动退成卡片，这是设计好的，不是 bug
- `confidence` = 命中字数 / 总字数，**不是识别准确率**，只表示"这句话有多少能用手语表达"
- 骨架动画还没接进这个接口（`segments[].mode` 目前只有 `sign` / `fingerspell` / `subtitle`）

---

## 下一步

1. 录 12 个词的视频，放进 `media/course/`（文件名 = gloss，如 `START.mp4`）→ 对应段自动变 `mode=sign`
2. 把骨架动画也接进契约：`mode: skeleton` + `keypoints_url`（播放器那边已经能播，只是接口没给）
3. 把"最长匹配"换成"术语 + 复合词拆分 + 兜底"
4. 加缓存与并发（现在单进程 + 内存字典，5 个人够用）

---

## 不负责

识别（手语→文字）、界面、模型训练。**本期只做单向**。
