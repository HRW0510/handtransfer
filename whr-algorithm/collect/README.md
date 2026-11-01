# collect —— 采集与导出

**负责人：吴浩然**

> 一句话：**把人的动作，变成 258 个数字。**
> 输入是摄像头或手机视频，输出是 `.npy` 样本，再导出成播放器能播的 JSON。

> 📖 第一次用先看 **[命令清单.md](命令清单.md)**（照抄就能跑）或 **[使用说明.md](使用说明.md)**（讲怎么录、怎么判断录废了）。
> 本文只讲这个模块为什么这么设计。

---

## 两条入口

| 入口 | 用什么 | 适合 |
|---|---|---|
| `capture.py` | 电脑摄像头，现场按空格 | 自己录、改得快 |
| `video_to_npy.py` | 手机录好的 mp4 | 别人帮你录、一次录很多 |

两条最后都落成同一种格式，`export_skeleton.py` 不关心它们是哪来的。

---

## 职责

- 摄像头预览 + 骨架实时可视化（确认手有没有框进去）
- 按词表录样本，自动命名落盘（`samples/<term_id>/<term_id>-<时间>-<序号>.npy`）
- **录完体检（QC）**：可见度 / 双手 / 上身占比 / 动作幅度，红的直接重录
- 视频转关键点（`video_to_npy.py`，支持掐头去尾、批量、试跑）
- 导出成播放器格式（`export_skeleton.py --samples`，顺带写 `manifest.json`）

---

## 输出

```
collect/samples/
├── C001/
│   ├── C001-20261030-220538-01.npy
│   └── C001-20261030-220608-02.npy
├── index.csv     ← 每条一行：词号、gloss、文件、帧数、秒数、时间
└── qc.csv        ← 每条一行：等级、可见度、双手、上身、幅度、备注
```

一条样本 = 258 维 × T 帧的 float32，3 秒约 15KB。

> `samples/`、`*.npy`、`*.mp4` 都在 `.gitignore` 里——**样本不进仓库**。
> 要给别人看，走 `export_skeleton.py --samples` 导出 JSON（几 KB 一条，入库）。

---

## 骨架向量格式（采集 / 训练 / 推理三方共用）

定义在 `skeleton.py`，**改格式必须三处同时改**：

| 区段 | 内容 | 维度 |
|---|---|---|
| 0 : 132 | 姿态 33 点 × (x, y, z, visibility) | 132 |
| 132 : 195 | 左手 21 点 × (x, y, z) | 63 |
| 195 : 258 | 右手 21 点 × (x, y, z) | 63 |

- 坐标是 MediaPipe 归一化坐标（0~1）
- 某只手没检测到 → 该段补 0，训练时当"缺失"处理
- 保存前已按"两肩中点 + 肩宽"归一化，站远站近都可用

---

## 本地跑

> 依赖装在**仓库根**的 `.venv`（speech 和 collect 共用）。
> 不要建在子目录里——以前踩过中文路径导致 mediapipe 的 C++ 层找不到 `binarypb` 的坑。

```powershell
cd D:\handtransfer

# 装依赖（一次；mediapipe 必须 0.10.21，0.10.3x 删了 solutions API）
.\.venv\Scripts\python.exe -m pip install -r .\whr-algorithm\collect\requirements.txt

# 看词表 + 每个词已采多少
.\.venv\Scripts\python.exe .\whr-algorithm\collect\capture.py --list

# 录（空格录、n 换词、q 退出）
.\.venv\Scripts\python.exe .\whr-algorithm\collect\capture.py --word C001

# 视频批量转（文件名 = term_id）
.\.venv\Scripts\python.exe .\whr-algorithm\collect\video_to_npy.py --dir D:\videos

# 导出成播放器 JSON
.\.venv\Scripts\python.exe .\whr-algorithm\collect\export_skeleton.py --samples
```

---

## 采集建议

1. **当前只有 12 个词**（C001–C012），每个词 **3 条起**，共 36 条，约 20 分钟
2. 同一个词的三条，手的位置、距离、速度略变——数据多样性靠这个
3. 距离 **1.5–2.5 米**，上半身完整入画，手不要出画
4. 别背光；室内正常光就够
5. 录完先 `--list` 看数量，再看 `qc.csv` 里有没有红
6. 以后词表扩到 100 个时，再按同样方式补——**别一次录 20 条，先 3 条跑通**

---

## 不负责

训练、识别、界面渲染——那些不在本期范围。

---

## 不存视频

摄像头那条路，原始画面只存在于内存，脚本退出即消失。

手机视频那条路，原文件留在 `D:\videos`（本地，不入库、不上传）；转完之后只保留关键点。
