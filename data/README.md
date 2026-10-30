# data/ —— 词表、评测集、样本清单

**负责人：吴浩然**

## 目录约定

```
data/
├── vocabulary/         # 词表（csv/json），一版一个文件，别原地覆盖
├── raw/                # 原始采集样本（不进仓库，各人本地）
├── processed/          # 特征/切片（不进仓库）
└── eval/               # 评测集清单 + 评测报告
```

## 规矩

- **原始数据不进仓库**（体积大、涉及隐私），只进清单和哈希
- 词表每次改都新建版本文件：`vocabulary-v3-20261105.csv`
- 评测报告写清楚：多少样本、谁录的、在什么设备上、准确率多少

## 不负责

采集工具在 `whr-algorithm/collect`，模型在 `whr-algorithm/recognition`，场景包见 `data/scenarios/`。
