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
    """(T, 258) → (T, 258)，逐帧归一化。"""
    return np.stack([normalize_frame(f) for f in seq]).astype(np.float32)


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
