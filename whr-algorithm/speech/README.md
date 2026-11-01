# speech —— 语音 → 文字

**负责人：吴浩然**

> 课程里的另一种输入：**老师讲课的声音 → 屏幕上滚动的文字**。
> 它是"让聋人听懂"的一半；另一半是 `../server/`（文字 → 手语）。

---

## 三段管线

```
麦克风 → ASR（语音转文字） → 术语纠错 / 标点 → 输出
                                             ├── 大字字幕（必须有）
                                             └── 需要时再交给 T2S 转手语
```

## 技术选型（已定）

| 环节 | 用什么 | 状态 |
|---|---|---|
| ASR | **faster-whisper**（本地、可离线、中文可用） | ✅ 跑通 |
| 术语纠错 | 热词表 + `initial_prompt` 提示词 | ❌ 没做 |
| 输出 | 时间戳分段 + 全文 + 实时率（RTF） | ✅ 有 |

---

## 目录

```
speech/
├── asr/          # transcribe.py：麦克风 / 文件 → 文字 + 时间戳
├── terms/        # 术语表、同音词纠错（空着）
└── eval/         # 测试集与 CER 结果（空着）
```

---

## 环境（已装好，换电脑时看这里）

**前提：Python 3.12**（3.13/3.14 装不上 `ctranslate2`）。

依赖装在**仓库根**的 `.venv`。第一次在仓库根跑一次自检：

```powershell
cd D:\handtransfer
.\.venv\Scripts\python.exe .\whr-algorithm\speech\asr\transcribe.py --check
```

正常会打印 `faster_whisper / sounddevice / numpy / ctranslate2` 的版本，最后 `cuda设备=1`（有显卡）。

跑一段：

```powershell
# 麦克风录 5 秒
.\.venv\Scripts\python.exe .\whr-algorithm\speech\asr\transcribe.py --mic 5

# 转一个音频文件
.\.venv\Scripts\python.exe .\whr-algorithm\speech\asr\transcribe.py --file D:\audio\lesson.wav
```

首次会下模型（`small` 约 460MB），之后离线可跑。结果落在 `speech/outputs/`（已 gitignore）。

> 本机有 NVIDIA 显卡时加 `--device cuda --compute-type float16`，快 5–10 倍。
> 模型下载不动就用 `speech/scripts/fetch-model.ps1` 断点续传，见该脚本头部说明。

### ⚠️ Windows 上 `Activate.ps1` 可能报「证书已被颁发者直接吊销」

Python 官方 venv 里的 `Activate.ps1` 带 PSF 的代码签名，那张证书是 2024-12-03 ~ 12-06 的三天短证书，早已过期吊销，PowerShell 的 `RemoteSigned` 会拒绝执行。

**绕过办法：别激活，直接用 `.venv\Scripts\python.exe`**（不激活也等价，激活只是改 PATH）。

---

## 现在能干什么 / 还没干什么

- ✅ 中文短句 → 文字，带时间戳和 RTF
- ✅ 麦克风实时录 + 文件转写
- ❌ 术语纠错（`terms/` 空）
- ❌ 测试集与 CER（`eval/` 空）
- ❌ 说话人分离

---

## 验收标准（自己先定，别等答辩）

- 安静环境、课堂语速下，中文 CER < 15%
- 走一遍真实课堂录音（3–5 分钟），人工核对术语错在哪、错多少
- 全程离线可跑

---

## 不负责

手语识别、界面渲染、T2S 服务（那些在 `../server/`、`../../cjj-course/terminal/`）。
