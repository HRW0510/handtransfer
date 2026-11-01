"""骨架 → 向量：采集、训练、推理三方共用这一份定义。

向量布局（258 维，float32）：
    0   : 132    姿态 33 点 × (x, y, z, visibility)
    132 : 195    左手 21 点 × (x, y, z)
    195 : 258    右手 21 点 × (x, y, z)

坐标是 MediaPipe 的归一化坐标（0~1，相对画面宽高）。
某只手/姿态没检测到时，对应段补 0 —— 训练时要把它当"缺失"处理，
不能直接当"手停在原点"。
"""

from __future__ import annotations

import numpy as np

PoseDim = 33
HandDim = 21
VEC_DIM = PoseDim * 4 + HandDim * 3 * 2  # 258

# 姿态里用来做归一化的两个点：左肩 11、右肩 12
_SHOULDER_L, _SHOULDER_R = 11, 12


def _landmarks(res, attr: str) -> np.ndarray | None:
    """从 MediaPipe 结果里取某一组关键点，没有就返回 None。"""
    group = getattr(res, attr, None)
    if group is None or group.landmark is None:
        return None
    return np.array(
        [[p.x, p.y, p.z, getattr(p, "visibility", 1.0)] for p in group.landmark],
        dtype=np.float32,
    )


def to_vector(res) -> np.ndarray:
    """MediaPipe Holistic 结果 → (258,) 向量。"""
    pose = _landmarks(res, "pose_landmarks")
    left = _landmarks(res, "left_hand_landmarks")
    right = _landmarks(res, "right_hand_landmarks")

    v = np.zeros(VEC_DIM, dtype=np.float32)
    if pose is not None:
        v[0:PoseDim * 4] = pose.reshape(-1)
    if left is not None:
        v[PoseDim * 4:PoseDim * 4 + HandDim * 3] = left[:, :3].reshape(-1)
    if right is not None:
        v[PoseDim * 4 + HandDim * 3:] = right[:, :3].reshape(-1)
    return v


def normalize_frame(v: np.ndarray, eps: float = 1e-4) -> np.ndarray:
    """平移到两肩中点、按肩宽缩放 —— 站远站近、偏左偏右都不影响结果。

    没检测到姿态时原样返回（不做缩放，免得把噪声放大）。
    """
    out = v.copy()
    pose = out[0:PoseDim * 4].reshape(PoseDim, 4)
    if pose[_SHOULDER_L, 3] <= 0 and pose[_SHOULDER_R, 3] <= 0:
        return out

    mid = (pose[_SHOULDER_L, :3] + pose[_SHOULDER_R, :3]) / 2.0
    scale = max(float(np.linalg.norm(pose[_SHOULDER_L, :3] - pose[_SHOULDER_R, :3])), eps)

    pose[:, :3] = (pose[:, :3] - mid) / scale
    hands = out[PoseDim * 4:].reshape(-1, 3)
    out[PoseDim * 4:] = ((hands - mid) / scale).reshape(-1)
    return out


def normalize_seq(seq: np.ndarray) -> np.ndarray:
    """(T, 258) → (T, 258)，逐帧归一化。

    ⚠️ 逐帧归一化会被单帧的检测噪声放大（肩宽一抖，整帧就缩放），
    新采的数据请用 `normalize_clip()`，它用整段的一个尺度。
    """
    return np.stack([normalize_frame(f) for f in seq]).astype(np.float32)


def normalize_clip(seq: np.ndarray, eps: float = 1e-4) -> np.ndarray:
    """(T, 258) 原始序列 → 用**整段**的中位肩宽 / 中位肩中点做一次归一化。

    逐帧归一化时，肩宽只要抖 5%，整帧所有点就跟着缩 5%，看着就是"乱飘"。
    整段共用一个尺度 + 一个原点，身体才站得稳。
    """
    seq = np.asarray(seq, dtype=np.float32)
    pose = seq[:, 0:PoseDim * 4].reshape(len(seq), PoseDim, 4)
    vis = (pose[:, _SHOULDER_L, 3] > 0.5) & (pose[:, _SHOULDER_R, 3] > 0.5)
    if not vis.any():
        return seq.copy()

    mids = (pose[vis, _SHOULDER_L, :3] + pose[vis, _SHOULDER_R, :3]) / 2.0
    widths = np.linalg.norm(pose[vis, _SHOULDER_L, :3] - pose[vis, _SHOULDER_R, :3], axis=1)
    mid = np.median(mids, axis=0)
    scale = max(float(np.median(widths)), eps)

    out = seq.copy()
    p = out[:, 0:PoseDim * 4].reshape(len(seq), PoseDim, 4).copy()
    p[:, :, :3] = (p[:, :, :3] - mid) / scale
    out[:, 0:PoseDim * 4] = p.reshape(len(seq), PoseDim * 4)

    h = out[:, PoseDim * 4:].reshape(len(seq), -1, 3).copy()
    h = (h - mid) / scale
    out[:, PoseDim * 4:] = h.reshape(len(seq), -1)
    return out


def _group_indices(start: int, n: int, has_vis: bool) -> np.ndarray:
    step = 4 if has_vis else 3
    return np.array([start + i * step + k for i in range(n) for k in range(3)], dtype=int)


def repair_gaps(seq: np.ndarray, max_gap: int = 4) -> np.ndarray:
    """短缺口线性补上：手短暂没认出来时，别让骨架"闪现"到 0 再跳回来。"""
    out = np.asarray(seq, dtype=np.float32).copy()
    for start, n, has_vis in ((0, PoseDim, True), (PoseDim * 4, HandDim, False),
                              (PoseDim * 4 + HandDim * 3, HandDim, False)):
        idx = _group_indices(start, n, has_vis)
        block = out[:, idx]
        present = np.abs(block).sum(axis=1) > 1e-9
        t = 0
        while t < len(present):
            if present[t]:
                t += 1
                continue
            a = t
            while t < len(present) and not present[t]:
                t += 1
            b = t                      # 缺口 [a, b)
            if a == 0 or b >= len(present) or (b - a) > max_gap:
                continue               # 开头/结尾/太长的缺口不动
            for k in range(1, b - a + 1):
                w = k / (b - a + 1)
                out[a + k - 1, idx] = (1 - w) * block[a - 1] + w * block[b]
    return out


def anchor_body(seq: np.ndarray, window: int = 15) -> np.ndarray:
    """把身体整体的低频漂移减掉——"飘"的主要来源。

    人站在镜头前不会整体平移，但摄像头估计出来的肩/胯中心会随呼吸、
    重心移动慢慢滑，最长能滑到 0.1 个肩宽；逐帧看只是"人站得不太正"，
    连起来播就像整个人在画面里飘。

    做法：取上半身四个点（双肩 + 双胯）的中点当身体位置，做 1 秒滑动平均
    得到"慢轨迹"，再从所有关节里减掉这条慢轨迹（保留动作本身的快速位移）。
    """
    out = np.asarray(seq, dtype=np.float64).copy()
    n = len(out)
    if n < 3:
        return out.astype(np.float32)
    window = max(3, min(window, n if n % 2 else n - 1))
    half = window // 2

    def xy(i):
        return out[:, i * 4:i * 4 + 2]

    center = (xy(11) + xy(12) + xy(23) + xy(24)) / 4.0   # 双肩 + 双胯
    kernel = np.ones(window) / window
    slow = np.empty_like(center)
    for axis in (0, 1):
        smooth = np.convolve(center[:, axis], kernel, "same")
        smooth[:half] = center[:half, axis]      # 两端用原值，别被补的 0 拉偏
        smooth[-half:] = center[-half:, axis]
        slow[:, axis] = smooth
    drift = slow - slow[0]                        # 相对第一帧漂了多少

    pose = out[:, :PoseDim * 4].reshape(n, PoseDim, 4)
    pose[:, :, 0] -= drift[:, 0:1]
    pose[:, :, 1] -= drift[:, 1:2]
    hands = out[:, PoseDim * 4:].reshape(n, -1, 3)
    hands[:, :, 0] -= drift[:, 0:1]
    hands[:, :, 1] -= drift[:, 1:2]
    out[:, :PoseDim * 4] = pose.reshape(n, -1)
    out[:, PoseDim * 4:] = hands.reshape(n, -1)
    return out.astype(np.float32)


def smooth_seq(seq: np.ndarray, fps: float = 15.0,
               min_cutoff: float = 0.6, beta: float = 0.05,
               d_cutoff: float = 1.0) -> np.ndarray:
    """One-Euro 滤波：慢动作时压抖动，快动作时不拖尾。

    摄像头出来的关键点逐帧有 2~3 像素的抖动，直接画就是"手在颤"。
    普通低通会把快动作也抹平，One-Euro 按速度自动调截止频率：
    动得快就少滤（保住轨迹），动得慢就多滤（压住抖动）。

    min_cutoff 越大越"跟手"、抖动越多；beta 越大越保护快动作。
    """
    import math

    x = np.asarray(seq, dtype=np.float64).copy()
    t_total = x.shape[0]
    te = 1.0 / max(float(fps), 1e-6)

    def alpha(cutoff):
        tau = 1.0 / (2.0 * math.pi * max(cutoff, 1e-6))
        return 1.0 / (1.0 + tau / te)

    a_d = alpha(d_cutoff)
    groups = (
        (0, PoseDim, True),
        (PoseDim * 4, HandDim, False),
        (PoseDim * 4 + HandDim * 3, HandDim, False),
    )
    for start, n, has_vis in groups:
        idx = _group_indices(start, n, has_vis)
        data = x[:, idx]
        present = np.abs(data).sum(axis=1) > 1e-9
        prev = None
        dx_hat = np.zeros(data.shape[1])
        for t in range(t_total):
            if not present[t]:
                prev = None                     # 断档之后重新起步，别跨缺口平滑
                dx_hat[:] = 0.0
                continue
            cur = data[t]
            if prev is None:
                prev = cur.copy()
                continue
            dx = (cur - prev) / te
            dx_hat = a_d * dx + (1.0 - a_d) * dx_hat
            cutoff = min_cutoff + beta * np.abs(dx_hat)
            a = 1.0 / (1.0 + (1.0 / (2.0 * math.pi * np.maximum(cutoff, 1e-6))) / te)
            nxt = a * cur + (1.0 - a) * prev
            data[t] = nxt
            prev = nxt
        x[:, idx] = data
    return x.astype(np.float32)


def draw(frame, res):
    """在 BGR 帧上画骨架（只画姿态和双手，不画面部）。

    刻意不镜像：画面里你的右手在右侧，跟你打手语时的实际左右一致，
    这样存下来的左右手指代不会反。（觉得别扭可以把摄像头画面理解成"别人看你"。）
    """
    import cv2
    import mediapipe as mp

    mp_drawing = mp.solutions.drawing_utils
    mp_holistic = mp.solutions.holistic

    for group, spec in (
        (res.pose_landmarks, mp_holistic.POSE_CONNECTIONS),
        (res.left_hand_landmarks, mp_holistic.HAND_CONNECTIONS),
        (res.right_hand_landmarks, mp_holistic.HAND_CONNECTIONS),
    ):
        if group is None:
            continue
        mp_drawing.draw_landmarks(
            frame,
            group,
            spec,
            landmark_drawing_spec=mp_drawing.DrawingSpec(color=(0, 255, 0), thickness=2, circle_radius=2),
            connection_drawing_spec=mp_drawing.DrawingSpec(color=(0, 180, 255), thickness=2),
        )
    return frame
