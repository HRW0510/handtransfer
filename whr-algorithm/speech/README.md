# speech —— 口语翻译（医护 → 聋人）

**负责人：吴浩然**

急诊闭环的另一半：聋人打手语走识别侧，**医护说话走这一侧**。

## 三段管线

```
麦克风 → ASR（语音转文字） → 术语纠错 / 结构化 → 输出（大字 + 手语视频 / 图示）
```

## 待定技术选型

| 环节 | 候选 | 备注 |
|---|---|---|
| ASR | FunASR（中文强、可离线）、Whisper（通用、稍慢） | 先本地跑通，别上云 |
| 术语纠错 | 热词表 + 编辑距离替换 | 急救术语自己整理 100 条 |
| 输出 | 大字（必须有）、TTS→手语视频（二期） | 二期别在一期承诺 |

## 目录

```
speech/
├── asr/          # 识别封装（输入 wav/麦克风流，输出 text + 置信度）
├── terms/        # 急救术语表、同音词纠错
└── eval/         # 20 句急诊常用语的测试集与 CER 结果
```

## 本地环境（Windows，第一次跑之前做）

**前提：Python 3.12**（3.13/3.14 装不上 `ctranslate2`）。没有就装：

```powershell
winget install -e --id Python.Python.3.12
```

装完**关掉终端重开**，在仓库根目录跑一次（装依赖 + 自检）：

```powershell
powershell -ExecutionPolicy Bypass -File .\whr-algorithm\speech\scripts\setup_env.ps1
```

跑通后，在**仓库根目录**直接用 `.venv` 里的 python（不要用 Activate.ps1，见下方说明）：

```powershell
cd D:\handtransfer
.\.venv\Scripts\python.exe .\whr-algorithm\speech\asr\transcribe.py --mic 5
```

首次会下载模型（`small` 约 460MB，走本地缓存），之后离线可跑。
结果落在 `speech/outputs/`（已 gitignore，不进仓库）。

### ⚠️ Windows 上 `Activate.ps1` 可能报「证书已被颁发者直接吊销」

这不是我们的问题，是 Python 官方安装包的一个已知缺陷：`venv` 里的 `Activate.ps1`
带着 Python Software Foundation 的代码签名，而那张证书是 2024-12-03 ~ 12-06 的
**三天短证书**，早已过期并被吊销。PowerShell 的 `RemoteSigned` 策略一见到
「有签名但证书失效」就拒绝执行。

三个绕过办法，任选其一：

| 办法 | 命令 | 说明 |
|---|---|---|
| **直接用 venv 的 python**（推荐） | `.\.venv\Scripts\python.exe .\whr-algorithm\speech\asr\transcribe.py --mic 5` | 不激活也等价，激活只是改 PATH |
| 当前窗口临时放开策略 | `Set-ExecutionPolicy -Scope Process Bypass` 再 `Activate.ps1` | 只影响这个窗口 |
| 用 cmd 的激活脚本 | `cmd /c .\.venv\Scripts\activate.bat` | 不经过 PowerShell 策略 |

（Python 3.12 的 `ctranslate2` 4.8.4 自带 CUDA 支持；`--check` 里
`cuda设备=1` 说明能用显卡，加 `--device cuda --compute-type float16` 会快 5–10 倍。）

### 现在能干什么 / 还没干什么

- 能：中文短句 → 文字，带时间戳和 RTF
- 没做：术语纠错（`terms/` 还空着）、20 句测试集与 CER（`eval/` 还空着）、分段说话人

## 不负责

手语识别（在 `../recognition/`）、界面渲染（在 `../../cjj-course/terminal/`）。

## 验收标准（自己先定，别等答辩）

- 安静环境中文短句 CER < 15%
- 20 句急诊常用语里，"过敏/用药/既往史"三类关键词识别正确率 ≥ 90%
- 全程离线可跑
