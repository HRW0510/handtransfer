# collect —— 采集与校准工具

**负责人：吴浩然**

> 📖 **第一次用先看 [使用说明.md](使用说明.md)**：怎么启动、按哪个键、录完在哪看、怎么退出。
> 本文只讲这个模块为什么这么设计。

## 职责

- 摄像头预览 + 骨架点实时可视化（确认手有没有框进去）
- 按场景包词表录样本（急诊先录 51 词）：每个词 20 遍，自动落盘 + 命名
- 设备标定：摄像头视角、定向麦克风增益
- 标注小工具：快速检查样本好坏、删废样本
- 校准流程：首次使用时的引导

## 输入 / 输出

- 输入：摄像头画面（只在内存里，**不落盘**）
- 输出：`collect/samples/<term_id>/<term_id>-<时间戳>-<序号>.npy` + `collect/samples/index.csv`
- 一条样本 = 258 维 × T 帧的 float32 数组，约 15KB（3 秒）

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

## 本地跑

> 依赖装在**仓库根**的 `.venv`（一个环境给 speech 和 collect 共用）。
> 不要建在子目录里——以前踩过中文路径导致 mediapipe 的 C++ 层找不到 `binarypb` 的坑，
> 现在虽然路径全 ASCII，仍然统一放根目录，别再来第二次。

```powershell
cd D:\handtransfer

# 建虚拟环境（一次）
.tools\python312\python.exe -m venv .venv

# 装依赖（一次；mediapipe 必须 0.10.21，0.10.3x 删了 solutions API）
.\.venv\Scripts\python.exe -m pip install -r .\whr-algorithm\collect\requirements.txt

# 验证旧 API 在（必须 True）
.\.venv\Scripts\python.exe -c "import mediapipe as mp; print(hasattr(mp,'solutions'))"

# 看词表 + 每个词已采多少
.\.venv\Scripts\python.exe .\whr-algorithm\collect\capture.py --list

# 开始录（从 C001 开始）
.\.venv\Scripts\python.exe .\whr-algorithm\collect\capture.py --word C001 --yes
```

按键：`空格` 录一条（1 秒倒计时 + 3 秒录制）｜`n`/`p` 换词｜`1-9` 跳词｜`q` 退出。

## 采集建议

1. **一次只录一个词**，录完按 `n` 换下一个；同一个词连着录 20 条，中途换一下手的位置和距离（数据多样性）
2. 距离 **1.5–2.5 米**，上半身完整入画，手不要出画
3. 别背光；室内正常光就够
4. 每个词 20 条 × 51 词 ≈ **1020 条，一个人约 1.5–2 小时**
5. 录完先 `--list` 检查：缺条数的会标出来

## 不负责

训练、识别、界面美化（那些在 `recognition/`）。

## 不存视频

原始画面只存在于内存，脚本退出即消失。这是产品红线（原始影像不留存），也是说明书里的合规亮点。
