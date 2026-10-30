# server —— 文字→手语 服务

**负责人：吴浩然**

这个目录对外只有一个东西：**一个 HTTP 接口**。宿主（进杰的课程平台、礼靖的项目管理平台）调它，拿回一串能播的手语片段。

接口文档只有一份，以 `../../contracts/api.md` 为准。本文件只讲怎么跑。

## 现在有什么

| 文件 | 是什么 |
|---|---|
| `mock_t2s.py` | **能跑的 mock**：零依赖，按契约返回结果，有视频就播、没有就降级 |
| `media/<scene>/<GLOSS>.mp4` | 手语视频，按 word-gloss 命名（见 `media/README.md`） |

mock 的作用是**让别人不用等我**。进杰和礼靖今天就能接上，看到界面跑起来；等视频录好、真服务写好，他们只改一个 URL。

## 跑起来
```powershell
cd D:\handtransfer\whr-algorithm\server
D:\handtransfer\.tools\python312\python.exe mock_t2s.py
# 或者指定端口 / 让同网段手机访问
D:\handtransfer\.tools\python312\python.exe mock_t2s.py --port 8000 --host 0.0.0.0
```

自测：

```powershell
curl http://127.0.0.1:8000/v1/health

curl -X POST http://127.0.0.1:8000/v1/text-to-sign ^
  -H "Content-Type: application/json" ^
  -d "{\"text\":\"点击提交按钮\",\"scene\":\"course\"}"
```

（PowerShell 里用 `Invoke-RestMethod` 更省事，注意中文要 `[System.Text.Encoding]::UTF8.GetBytes($body)`，否则会乱码。）

## 现在的行为（mock 阶段，必须知道）

- **全部会降级**：因为一条视频都还没录，所有命中术语都会返回 `mode=fingerspell`
- **`media=null` 是常态**：播放器会自动退成大字卡片，这是设计好的，不是 bug
- 覆盖率 `confidence` = 命中字数 / 总字数，**别拿它当准确率**，它只是"这句子有多少能用手语表达"

## 下一步换掉什么

1. 录 20 个术语的视频，放进 `media/course/` → 对应段自动变成 `mode=sign`
2. 把"最长匹配"换成"术语 + 指语 + 兜底"的正式检索（`recognition/` 之后接进来）
3. 加缓存与并发（现在是单进程 + 内存字典，够 5 个人用）

## 不负责

识别（手语→文字）、界面、模型训练。**本期只做单向**。
