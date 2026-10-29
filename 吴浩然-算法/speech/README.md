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
powershell -ExecutionPolicy Bypass -File .\吴浩然-算法\speech\scripts\setup_env.ps1
```

跑通后，在 `吴浩然-算法/speech` 下用 `.venv` 里的 python：

```powershell
.\.venv\Scripts\Activate.ps1
python asr/transcribe.py --mic 5
```

首次会下载模型（`small` 约 460MB，走本地缓存），之后离线可跑。
结果落在 `speech/outputs/`（已 gitignore，不进仓库）。

### 现在能干什么 / 还没干什么

- 能：中文短句 → 文字，带时间戳和 RTF
- 没做：术语纠错（`terms/` 还空着）、20 句测试集与 CER（`eval/` 还空着）、分段说话人

## 不负责

手语识别（在 `recognition/`）、界面渲染（在 `terminal/`）。

## 验收标准（自己先定，别等答辩）

- 安静环境中文短句 CER < 15%
- 20 句急诊常用语里，"过敏/用药/既往史"三类关键词识别正确率 ≥ 90%
- 全程离线可跑
