"""关键点动作（258 维 JSON）→ MMS-Player 词典（每个词条一个 .blend，驱动 Gloria 骨架）。

MMS-Player 只认它自己的词典：<词典目录>/signs/trimmed/<GLOSS>.blend，里面要有两段动作——
身体 `updated_<GLOSS>`（Gloria 骨骼的 rotation_euler 曲线，ZXY）和面部 `blendshapes_<GLOSS>`。
本脚本把 player/samples 里的自录关键点重定向到 Gloria 骨架，生成这样的词典。

必须用 Blender 4.2 运行（它带 bpy 与 mathutils）：

    <blender.exe> --background --factory-startup --python whr-algorithm/mms/kp2gloria.py -- \
        --mms-player-dir <MMS-Player 目录> \
        --samples-dir whr-algorithm/player/samples \
        --out-dict whr-algorithm/mms/dictionary

坐标约定（来自数据核查，见 README）：
    - 采集未镜像：人的左肩在画面右侧 → 画面 x 正向 = Gloria 的 +X（她的左侧）
    - 画面 y 向下 → Gloria 的 -Z；MediaPipe z 越小越近镜头 → Gloria 的 +Y（Gloria 面朝 -Y）
    - 自录画面 1280×720，x、y 分别按宽、高归一化，y 要乘 9/16 才与 x 同尺度（--y-aspect）

重定向方法：逐骨"对准"。上臂用"肩→肘方向 + 肘弯曲平面"两轴对齐（避免手肘乱扭），前臂只对准方向，
手掌用"腕→中指根 + 小指根→食指根"两轴对齐，指节逐段对准。躯干、头、腿保持静止姿态。
这只是把关键点搬到骨架上，不代表打法正确；语言质量需另行验证。
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import sys
from pathlib import Path

import bpy
from mathutils import Matrix, Vector

POSE_LEN = 33 * 4
HAND_LEN = 21 * 3
DIM = POSE_LEN + 2 * HAND_LEN

ARMATURE_NAME = "skeleton #5"      # MMS-Player 的 TARGET_ARMATURE_NAME
FACE_MESH_NAME = "gloria"          # MMS-Player 的 TARGET_FACE_MESH_NAME
BODY_PREFIX = "updated_"           # MMS-Player action_utils.BODY_ACTION_PREFIX
FACE_PREFIX = "blendshapes_"       # MMS-Player action_utils.FACE_ACTION_PREFIX
SCENE_FILE = "gloria-260813.blend"

# 人的哪一侧 → Gloria 的哪一侧，及对应的关键点编号
SIDES = {
    "L": {"shoulder": 11, "elbow": 13, "wrist": 15, "hand": POSE_LEN},
    "R": {"shoulder": 12, "elbow": 14, "wrist": 16, "hand": POSE_LEN + HAND_LEN},
}
# MediaPipe 手部 21 点 → Gloria 手指骨。食指~小指的掌骨（Finger1..4）跟手掌走，不单独驱动。
FINGER_CHAINS = {
    "0": [("Finger0", 1, 2), ("Finger01", 2, 3), ("Finger02", 3, 4)],
    "1": [("Finger11", 5, 6), ("Finger12", 6, 7), ("Finger13", 7, 8)],
    "2": [("Finger21", 9, 10), ("Finger22", 10, 11), ("Finger23", 11, 12)],
    "3": [("Finger31", 13, 14), ("Finger32", 14, 15), ("Finger33", 15, 16)],
    "4": [("Finger41", 17, 18), ("Finger42", 18, 19), ("Finger43", 19, 20)],
}
FRONT = Vector((0.0, -1.0, 0.0))   # Gloria 面朝 -Y

# 退化手的判定阈值（肩宽为单位）。正常帧手腕间距 0.01–0.17，退化帧 2.8 以上；
# 正常手掌长度在片段内基本稳定，退化帧缩到中位数的 5%–50%。
HAND_WRIST_MAX_GAP = 0.5
PALM_MIN_RATIO = 0.6
# 手掌平面质量：腕→中指根 与 小指根→食指根 的叉积（正弦）小于此值时，
# 说明手几乎侧对镜头或关键点共线，掌面法向不可信，沿用上一帧的手部朝向。
PALM_MIN_AREA = 0.25
# 每帧最大转角（30 fps 下 20° ≈ 600°/s）。超过就分几帧追上，防止单帧闪跳。
MAX_STEP_DEG = {"arm": 25.0, "hand": 20.0, "finger": 30.0}

# 指节屈伸限位（度）：(最大屈曲, 允许的过伸)，按关节从近到远。
# MCP 允许少量过伸；PIP/DIP 几乎不能反向弯。拇指单独一套（在掌面内做对掌，不绕指骨铰链）。
FINGER_LIMITS = {
    "mcp": (95.0, 8.0),
    "pip": (115.0, 5.0),
    "dip": (85.0, 5.0),
}
FINGER_SPREAD_DEG = {"mcp": 30.0, "pip": 10.0, "dip": 8.0}
THUMB_PALM_BACK_DEG = 10.0     # 拇指指节向手背侧的允许角
THUMB_PALM_FRONT_DEG = 55.0    # 向掌心侧（对掌）的允许角
THUMB_INPLANE_DEG = (60.0, 10.0)  # 掌面内的屈曲上限、过伸


def palm_size(pts: list, y_aspect: float) -> float:
    """腕→中指根的长度（x、y 校正到同一尺度）。"""
    return math.hypot(pts[9][0] - pts[0][0], (pts[9][1] - pts[0][1]) * y_aspect)


def clip_palm_ref(frames: list, y_aspect: float) -> dict:
    """每只手在整段里的手掌长度中位数；用来识别缩小的退化帧。"""
    ref = {}
    for s, ids in SIDES.items():
        sizes = []
        for f in frames:
            fr = Frame(f, y_aspect, 1.0)
            pts = fr.raw_hand(ids["hand"])
            if max(max(abs(p[k] - pts[0][k]) for k in range(3)) for p in pts) < 1e-6:
                continue
            o = ids["wrist"] * 4
            if f[o + 3] >= 0.3 and math.hypot(pts[0][0] - f[o], (pts[0][1] - f[o + 1]) * y_aspect) > HAND_WRIST_MAX_GAP:
                continue
            sizes.append(palm_size(pts, y_aspect))
        sizes.sort()
        ref[s] = sizes[len(sizes) // 2] if sizes else 0.0
    return ref


# 前臂 : 上臂（Gloria：肘→腕 21.4 / 肩→肘 25.8）
FOREARM_RATIO = 0.83
UPPER_ARM_MIN = 0.85
FOREARM_TWIST = 0.7    # 手掌内外旋分给前臂的比例
# 手腕高于肩线多少（肩宽单位）时从"臂长比例"过渡到"肩→鼻锚点"
FACE_BLEND = (-0.25, 0.25)
# 手腕不穿进身体：Gloria 面朝 -Y，前表面实测 胸腹 y≈-18、颈 -10~-14、脸 -16~-18；腕心再留约 3 cm
BODY_CLEAR = [  # (|x| 上限, z 下限, z 上限, 手腕 y 上限)
    (14.0, 88.0, 133.0, -21.0),
    (12.0, 133.0, 148.0, -14.0),
    (9.0, 148.0, 172.0, -20.0),
]
# 锁骨联动（肩肱节律的简化）：上臂抬过 40° 后，每多抬 1° 锁骨上提 0.3°，最多 15°；前伸最多 10°
CLAV_START = 40.0
CLAV_ELEV_RATIO = 0.3
CLAV_ELEV_MAX = 15.0
CLAV_FWD_RATIO = 0.15
CLAV_FWD_MAX = 10.0
FLIP_JUMP_DEG = 45.0   # 手掌朝向单帧跳变阈值（30 fps 下 45° ≈ 1350°/s，超过真实翻掌速度）
FLIP_HOLD = 8          # 最多保持几帧（30 fps 下约 0.27 秒）
TWIST_MAX = math.radians(210.0)   # 手相对前臂静止姿态的总扭转上限（旋前 + 旋后约 180°，留余量）   # 上臂长度下限（肩宽单位）；12 段样本的二维 p95 为 0.82–0.93


def clip_arm_lengths(frames: list, y_aspect: float) -> dict:
    """每侧上臂、前臂的真实长度（肩宽单位），用来从二维投影反推前伸深度。
    上臂多数时间贴着身体正面，取二维长度的 95% 分位数；前臂按 Gloria 比例换算。"""
    out = {}
    for s, ids in SIDES.items():
        lens = []
        for f in frames:
            a, b = ids["shoulder"] * 4, ids["elbow"] * 4
            if f[a + 3] < 0.3 or f[b + 3] < 0.3:
                continue
            lens.append(math.hypot(f[b] - f[a], (f[b + 1] - f[a + 1]) * y_aspect))
        lens.sort()
        ua = max(lens[int(len(lens) * 0.95) - 1] if lens else 0.0, UPPER_ARM_MIN)
        out[s] = (ua, ua * FOREARM_RATIO)
    return out


def clip_body_ref(frames: list, y_aspect: float) -> dict | None:
    """整段的身体参考（源坐标，竖直向上为正）：双肩中点、肩宽、鼻子与髋部相对肩线的高差。
    人在镜头前基本不动，取中位数，避免逐帧抖动带着手一起抖。"""
    def med(v):
        v = sorted(v)
        return v[len(v) // 2] if v else None
    mx, mz, sw, nose, hip = [], [], [], [], []
    for f in frames:
        if min(f[11 * 4 + 3], f[12 * 4 + 3]) < 0.5:
            continue
        lx, lz = f[11 * 4], -f[11 * 4 + 1] * y_aspect
        rx, rz = f[12 * 4], -f[12 * 4 + 1] * y_aspect
        mx.append((lx + rx) / 2)
        mz.append((lz + rz) / 2)
        sw.append(math.hypot(lx - rx, lz - rz))
        if f[3] >= 0.5:
            nose.append(-f[1] * y_aspect - (lz + rz) / 2)
        if min(f[23 * 4 + 3], f[24 * 4 + 3]) >= 0.5:
            hip.append((lz + rz) / 2 + (f[23 * 4 + 1] + f[24 * 4 + 1]) / 2 * y_aspect)
    if not sw:
        return None
    w = med(sw)
    return {"x": med(mx), "z": med(mz), "sw": w,
            "nose": med(nose) if nose else 0.70 * w,      # 12 段样本的中位数约 0.70 肩宽
            "hip": med(hip) if hip else 1.65 * w}         # 约 1.65 肩宽


def lift(a: Vector, b: Vector, length: float) -> Vector:
    """b 相对 a 的二维投影比 length 短时，把 b 往身体前方（-Y）推出缺的深度。"""
    d2 = math.hypot(b.x - a.x, b.z - a.z)
    dz = math.sqrt(max(0.0, length * length - d2 * d2))
    return Vector((b.x, a.y - dz, b.z))


def bone_kind(name: str) -> str:
    if "Finger" in name:
        return "finger"
    return "hand" if name.endswith("_Hand") else "arm"


def parse_args() -> argparse.Namespace:
    argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    ap = argparse.ArgumentParser(description="关键点 → MMS-Player 词典（Gloria）")
    ap.add_argument("--mms-player-dir", required=True)
    ap.add_argument("--samples-dir", required=True, help="含 manifest.json 与 <term_id>.json 的目录")
    ap.add_argument("--out-dict", required=True, help="输出的词典根目录")
    ap.add_argument("--only", default="", help="只生成这些 term_id，逗号分隔")
    ap.add_argument("--source-fps", type=float, default=30.0,
                    help="录制的真实帧率。capture.py 不控帧率，3 秒录得 88–89 帧，约 30 fps；JSON 里写的 15 不可信")
    ap.add_argument("--y-aspect", type=float, default=9.0 / 16.0,
                    help="y 乘的系数，让 y 与 x 同尺度。1280×720 采集为 9/16；正方形画面为 1")
    ap.add_argument("--z-scale", type=float, default=1.0, help="手部 z 的系数（手掌长度验证过，默认 1）")
    ap.add_argument("--pose-z", type=float, default=0.0,
                    help="姿态点 z 的系数。样本里姿态 z 约为手部 z 的 30 倍且符号不稳定，默认 0：不用，改按骨长反推前伸深度")
    ap.add_argument("--finger-smooth", type=float, default=0.5,
                    help="手指方向的指数平滑系数，1 = 不平滑")
    ap.add_argument("--no-trim", action="store_true", help="不裁掉片段开头的静止帧")
    ap.add_argument("--rest-from", default="C002", help="REST（静止姿态）词条取哪个片段的第 0 帧")
    ap.add_argument("--rest-seconds", type=float, default=0.5)
    return ap.parse_args(argv)


# ---------------------------------------------------------------- 骨架静止数据

def load_rest(mms_dir: Path) -> dict:
    """读 Gloria 场景，取每根骨骼的静止矩阵（骨架空间）、父骨名、动画骨骼表、面部形变名。"""
    scene_path = mms_dir / "assets" / SCENE_FILE
    if not scene_path.is_file():
        raise SystemExit(f"找不到 Gloria 场景：{scene_path}")
    with bpy.data.libraries.load(str(scene_path)) as (src, dst):
        dst.objects = [n for n in src.objects if n in (ARMATURE_NAME, FACE_MESH_NAME)]
    objs = {o.name: o for o in dst.objects if o is not None}
    arm = objs[ARMATURE_NAME]
    if arm.matrix_world != Matrix.Identity(4):
        raise SystemExit("Gloria 骨架的世界矩阵不是单位阵，本脚本的方向换算不成立")
    rest = {}
    for b in arm.data.bones:
        name = b.name.replace(" ", "_")   # MMS-Player initialize_target_armature 的同一改名
        rest[name] = {
            "M": b.matrix_local.to_3x3().copy(),
            "head": b.head_local.copy(),
            "parent": b.parent.name.replace(" ", "_") if b.parent else None,
        }
    face = objs.get(FACE_MESH_NAME)
    morphs = []
    if face is not None and face.data.shape_keys is not None:
        ref = face.data.shape_keys.reference_key
        morphs = [k.name for k in face.data.shape_keys.key_blocks if k != ref]
    animated = json.loads((mms_dir / "assets" / "animated_bones.json").read_text(encoding="utf-8"))
    missing = [n for n in animated if n not in rest]
    if missing:
        raise SystemExit(f"animated_bones.json 里的骨骼不在 Gloria 上：{missing}")
    # 身体锚点（把源动作的手腕位置按肩—鼻—髋映射到 Gloria 身上用）
    sh_l, sh_r = rest["Bone_L_UpperArm"]["head"], rest["Bone_R_UpperArm"]["head"]
    nose_z = sh_l.z + 13.6   # 找不到面部网格时的退路（实测鼻尖 155.6）
    if face is not None:
        mw = face.matrix_world
        cand = [mw @ v.co for v in face.data.vertices]
        cand = [c for c in cand if abs(c.x) < 1.0 and sh_l.z < c.z < sh_l.z + 30.0]
        if cand:
            nose_z = min(cand, key=lambda c: c.y).z   # 面部中线最靠前的点 = 鼻尖
    anchors = {"sw": (sh_l - sh_r).length, "sh_z": (sh_l.z + sh_r.z) / 2, "sh_y": (sh_l.y + sh_r.y) / 2,
               "nose_z": nose_z, "hip_z": (rest["Bone_L_Thigh"]["head"].z + rest["Bone_R_Thigh"]["head"].z) / 2}
    return {"bones": rest, "animated": animated, "morphs": morphs, "anchors": anchors}


# ---------------------------------------------------------------- 关键点 → 世界方向

class Frame:
    """一帧 258 维关键点，按 Gloria 世界坐标取点。

    姿态点的 z 与手部点的 z 尺度不同：样本里姿态 z 约为手部 z 的 30 倍，
    而且符号在各段之间不一致（同一腕点在两套点里 z 对不上），直接使用会把
    手臂拉进纵深——正面看就是"肘部一直伸直"。因此姿态点走 pose_z（默认 0），
    手部点仍用它们自己的 z（用手掌长度验证过，3D 与 2D 之比 1.03）。
    """

    def __init__(self, f: list, y_aspect: float, z_scale: float, pose_z: float = 0.0):
        self.f = f
        self.ay = y_aspect
        self.kz = z_scale
        self.pz = pose_z

    def _w(self, x: float, y: float, z: float, kz: float) -> Vector:
        return Vector((x, z * kz, -y * self.ay))

    def pose(self, i: int, min_vis: float = 0.3) -> Vector | None:
        o = i * 4
        if self.f[o + 3] < min_vis:
            return None
        return self._w(self.f[o], self.f[o + 1], self.f[o + 2], self.pz)

    def raw_hand(self, base: int) -> list:
        block = self.f[base:base + HAND_LEN]
        return [block[i * 3:i * 3 + 3] for i in range(21)]

    def hand(self, base: int, wrist: int, palm_ref: float) -> list | None:
        """21 个手部点；以下情况都视为"这一帧没认出手"：
        - 整块为 0，或塌成一点（旧导出把缺失的手也做了平移缩放，见审计 R-13）；
        - 手的腕点离姿态腕点太远，或手掌明显缩小——旧导出的平滑把真实手往那个塌缩点上拉，
          会出现几帧"缩成一团、飞离手腕"的过渡手，直接对准会让手掌近 180° 翻转。"""
        pts = self.raw_hand(base)
        spread = max(max(abs(p[k] - pts[0][k]) for k in range(3)) for p in pts)
        if spread < 1e-6:
            return None
        o = wrist * 4
        if self.f[o + 3] >= 0.3:
            gap = math.hypot(pts[0][0] - self.f[o], (pts[0][1] - self.f[o + 1]) * self.ay)
            if gap > HAND_WRIST_MAX_GAP:
                return None
        if palm_ref > 0 and palm_size(pts, self.ay) < PALM_MIN_RATIO * palm_ref:
            return None
        return [self._w(*p, self.kz) for p in pts]


# ---------------------------------------------------------------- 对准

def frame_from(primary: Vector, secondary: Vector) -> Matrix | None:
    """由主轴和副轴构造正交基（列向量：副轴正交化后、主轴、两者叉积）。"""
    y = primary.normalized()
    x = secondary - y * secondary.dot(y)
    if x.length < 1e-6 or primary.length < 1e-9:
        return None
    x.normalize()
    z = x.cross(y)
    m = Matrix((x, y, z)).transposed()
    return m


def swing(o_cur: Matrix, direction: Vector) -> Matrix:
    """最小旋转：把 o_cur 的 Y 轴转到 direction。"""
    y_cur = o_cur.col[1].copy()
    q = y_cur.rotation_difference(direction.normalized())
    return q.to_matrix() @ o_cur


def two_axis(o_rest: Matrix, rest_primary: Vector, rest_secondary: Vector,
             primary: Vector, secondary: Vector) -> Matrix | None:
    """把静止时的（主轴, 副轴）整体转到目标的（主轴, 副轴），返回目标朝向。"""
    a = frame_from(rest_primary, rest_secondary)
    b = frame_from(primary, secondary)
    if a is None or b is None:
        return None
    return b @ a.transposed() @ o_rest


class Retargeter:
    def __init__(self, rest: dict, finger_smooth: float, palm_ref: dict | None = None,
                 arm_len: dict | None = None, body_ref: dict | None = None):
        self.b = rest["bones"]
        self.arm_len = arm_len
        self.body = body_ref
        self.anchors = rest.get("anchors")
        self.seg_len = {}
        for s_ in ("L", "R"):
            sh_ = self.b[f"Bone_{s_}_UpperArm"]["head"]
            el_ = self.b[f"Bone_{s_}_Forearm"]["head"]
            wr_ = self.b[f"Bone_{s_}_Hand"]["head"]
            self.seg_len[s_] = ((el_ - sh_).length, (wr_ - el_).length)
        self.alpha = finger_smooth
        self.palm_ref = palm_ref or {"L": 0.0, "R": 0.0}
        self.limit = True
        self.prev_basis: dict[str, Matrix] = {}
        self.prev_dir: dict[str, Vector] = {}
        self.prev_palm: dict[str, dict] = {}
        self.prev_twist: dict[str, float] = {}
        self.prev_total_twist: dict[str, float] = {}
        self.prev_hand_world: dict[str, Matrix] = {}
        self.flip_hold: dict[str, int] = {}
        # 静止时的参考轴
        self.rest_axes = {}
        for s in ("L", "R"):
            ua = self.b[f"Bone_{s}_UpperArm"]["M"].col[1].copy()
            self.rest_axes[s] = {
                "ua": ua,
                "ua_bend": ua.cross(FRONT),   # T 姿势下肘向前弯，弯曲平面法向
                "palm_primary": self.b[f"Bone_{s}_Finger21"]["head"] - self.b[f"Bone_{s}_Hand"]["head"],
                "palm_lateral": self.b[f"Bone_{s}_Finger11"]["head"] - self.b[f"Bone_{s}_Finger41"]["head"],
            }
            # 静止手掌：掌心侧法向与屈伸铰链轴（骨架空间，左手掌心朝 -Z）
            n_rest = self.rest_axes[s]["palm_primary"].cross(self.rest_axes[s]["palm_lateral"]).normalized()
            if s == "R":
                n_rest = -n_rest
            self.rest_axes[s]["palm_normal"] = n_rest
            self.rest_axes[s]["hinge"] = self.rest_axes[s]["palm_primary"].normalized().cross(n_rest).normalized()

    def _cur(self, name: str, o: dict) -> Matrix:
        """父骨已摆好时，本骨在单位基姿态下的骨架空间朝向。"""
        bone = self.b[name]
        p = bone["parent"]
        if p is None:
            return bone["M"].copy()
        po = o.get(p)
        if po is None:
            po = self._cur(p, o)
            o[p] = po
        return po @ self.b[p]["M"].inverted() @ bone["M"]

    def _set(self, name: str, o: dict, basis: dict, o_des: Matrix | None) -> None:
        o_cur = self._cur(name, o)
        if o_des is None:
            # 本帧没数据：沿用上一帧的局部旋转，没有上一帧就用静止姿态
            b = self.prev_basis.get(name, Matrix.Identity(3))
            o[name] = o_cur @ b
            basis[name] = b
            return
        b = o_cur.inverted() @ o_des
        prev = self.prev_basis.get(name)
        if self.limit and prev is not None:
            # 限制每帧转角：转太多就只走一部分，剩下的留到后面几帧
            q0, q1 = prev.to_quaternion(), b.to_quaternion()
            if q0.dot(q1) < 0:
                q1.negate()
            step = math.degrees(q0.rotation_difference(q1).angle)
            limit = MAX_STEP_DEG[bone_kind(name)]
            if step > limit:
                b = q0.slerp(q1, limit / step).to_matrix()
                o_des = o_cur @ b
        o[name] = o_des
        basis[name] = b
        self.prev_basis[name] = b

    def _smooth(self, key: str, d: Vector) -> Vector:
        p = self.prev_dir.get(key)
        d = d.normalized()
        if p is not None and self.alpha < 1.0:
            d = (p * (1.0 - self.alpha) + d * self.alpha).normalized()
        self.prev_dir[key] = d
        return d

    @staticmethod
    def _clamp(v: float, lo: float, hi: float) -> float:
        return lo if v < lo else hi if v > hi else v

    def _palm_frame(self, s: str, h: list, ax: dict) -> dict | None:
        """手掌平面的法向与铰链轴（世界坐标）。掌心侧法向：左手 = 叉积本身，右手 = 反号。"""
        mid = h[9] - h[0]
        lat = h[5] - h[17]
        if mid.length < 1e-6 or lat.length < 1e-6:
            return None
        area = mid.cross(lat).length / (mid.length * lat.length)
        if area < PALM_MIN_AREA:
            return None   # 手几乎侧对镜头/关键点共线：掌面不可信
        n = mid.cross(lat).normalized()
        if s == "R":
            n = -n
        # 铰链轴 = 掌骨方向 × 掌心侧法向；两侧都指向"屈曲为正"的方向
        return {"n": n, "hinge": mid.normalized().cross(n).normalized()}

    def _limit_finger(self, d: Vector, p: Vector, hinge: Vector, palm_n: Vector,
                      thumb: bool, level: int) -> Vector:
        """把指节方向约束在解剖范围内：四指绕铰链轴屈伸（不允许向手背反弯），
        拇指在掌面内对掌、只允许很小的离面量。"""
        p = p.normalized()
        d = d.normalized()
        if thumb:
            in_plane = d - palm_n * d.dot(palm_n)
            if in_plane.length < 1e-4:
                in_plane = p.copy()
            in_plane.normalize()
            bend = math.degrees(math.acos(self._clamp(p.dot(in_plane), -1.0, 1.0)))
            bend = self._clamp(bend, -THUMB_INPLANE_DEG[1], THUMB_INPLANE_DEG[0])
            # 从 p 朝 in_plane 转 bend 度
            axis = p.cross(in_plane)
            if axis.length < 1e-6:
                new_in = p.copy()
            else:
                new_in = Matrix.Rotation(math.radians(bend), 3, axis.normalized()) @ p
            ncomp = self._clamp(d.dot(palm_n),
                                -math.sin(math.radians(THUMB_PALM_BACK_DEG)),
                                math.sin(math.radians(THUMB_PALM_FRONT_DEG)))
            out = new_in * math.sqrt(max(0.0, 1.0 - ncomp * ncomp)) + palm_n * ncomp
            return out.normalized()

        level_name = ("mcp", "pip", "dip")[min(level, 2)]
        max_flex, over = FINGER_LIMITS[level_name]
        spread = FINGER_SPREAD_DEG[level_name]
        e2 = hinge.cross(p)
        if e2.length < 1e-6:
            return p
        e2.normalize()
        e3 = p.cross(e2).normalized()
        a, b, c = d.dot(p), d.dot(e2), d.dot(e3)
        flex = math.degrees(math.atan2(b, a))
        abd = math.degrees(math.atan2(c, math.hypot(a, b)))
        flex = self._clamp(flex, -over, max_flex)
        abd = self._clamp(abd, -spread, spread)
        fr, ar = math.radians(flex), math.radians(abd)
        out = (p * math.cos(fr) + e2 * math.sin(fr)) * math.cos(ar) + e3 * math.sin(ar)
        return out.normalized()

    def to_gloria(self, p: Vector) -> Vector:
        """源点（x, 深度, 竖直）→ Gloria 骨架坐标。横向和深度按肩宽缩放；
        竖直方向分段：肩线以上按"肩→鼻"、以下按"肩→髋"对齐，这样手到嘴、到胸的相对位置不变。"""
        b, a = self.body, self.anchors
        k = a["sw"] / b["sw"]
        dz = p.z - b["z"]
        if dz >= 0:
            z = a["sh_z"] + dz / b["nose"] * (a["nose_z"] - a["sh_z"])
        else:
            z = a["sh_z"] + dz / b["hip"] * (a["sh_z"] - a["hip_z"])
        return Vector(((p.x - b["x"]) * k, a["sh_y"] + p.y * k, z))

    @staticmethod
    def clear_body(w: Vector) -> Vector:
        for xmax, z0, z1, ymax in BODY_CLEAR:
            if abs(w.x) < xmax and z0 <= w.z < z1 and w.y > ymax:
                return Vector((w.x, ymax, w.z))
        return w

    def arm_ik(self, s: str, S: Vector, W: Vector, E_hint: Vector | None) -> tuple:
        """两段臂解析 IK：肩 S 到腕目标 W，肘按 E_hint（源肘点映射过来）所在的一侧摆放。"""
        l1, l2 = self.seg_len[s]
        d = W - S
        dist = d.length
        lo, hi = abs(l1 - l2) + 1e-3, l1 + l2 - 1e-3
        if dist < 1e-6:
            return None, None
        if dist > hi or dist < lo:
            dist = self._clamp(dist, lo, hi)
            W = S + d.normalized() * dist
            d = W - S
        u = d.normalized()
        a = (l1 * l1 - l2 * l2 + dist * dist) / (2.0 * dist)
        h = math.sqrt(max(0.0, l1 * l1 - a * a))
        side = 1.0 if s == "L" else -1.0
        pole = (E_hint - S) if E_hint is not None else Vector((side * 0.4, 0.2, -1.0))
        pole = pole - u * pole.dot(u)
        if pole.length < 1e-4:
            pole = Vector((side * 0.4, 0.2, -1.0))
            pole = pole - u * pole.dot(u)
        E = S + u * a + pole.normalized() * h
        return E, W

    def solve(self, fr: Frame) -> dict[str, Matrix]:
        o: dict[str, Matrix] = {}
        basis: dict[str, Matrix] = {}
        for s, ids in SIDES.items():
            sh, el, wr = fr.pose(ids["shoulder"]), fr.pose(ids["elbow"]), fr.pose(ids["wrist"])
            ax = self.rest_axes[s]
            if self.arm_len is not None and sh is not None and el is not None:
                # 姿态 z 不可用：按骨长反推深度。手语动作在身体前方，深度取向前。
                ua_len, fa_len = self.arm_len[s]
                el = lift(sh, el, ua_len)
                if wr is not None:
                    wr = lift(el, wr, fa_len)

            # 锁骨：样本里肩点在抬手时几乎不动（双肩连线只有约 ±3° 的固定倾斜，像镜头/躯干歪斜），
            # 拿不到肩胛配合，所以按肩肱节律从本侧上臂推出来：上臂抬过 CLAV_START 后按比例上提，
            # 向前伸时略微前伸。只看本侧，单手抬起时另一侧肩不动。
            clav_name = f"Bone_{s}_Clavicle"
            o_des = None
            if sh is not None and el is not None:
                ua = (el - sh).normalized()
                lift_deg = math.degrees(math.acos(self._clamp(-ua.z, -1.0, 1.0)))   # 0 = 垂下，90 = 水平
                fwd_deg = math.degrees(math.asin(self._clamp(-ua.y, -1.0, 1.0)))     # 向身体前方
                e = math.radians(self._clamp((lift_deg - CLAV_START) * CLAV_ELEV_RATIO, 0.0, CLAV_ELEV_MAX))
                f = math.radians(self._clamp(fwd_deg * CLAV_FWD_RATIO, 0.0, CLAV_FWD_MAX))
                side = 1.0 if s == "L" else -1.0
                target = Vector((side * math.cos(e) * math.cos(f), -math.cos(e) * math.sin(f), math.sin(e)))
                o_des = swing(self._cur(clav_name, o), target)
            self._set(clav_name, o, basis, o_des)

            # 位置求解：源手腕按身体比例映射到 Gloria 身上，再用 Gloria 自己的骨长做 IK。
            # 只对齐方向时，Gloria 脖子短、肩宽，手会比真人更靠近头顶（DRINK 手到了额头）。
            # 两种映射按手的高度混合：胸口及以下按臂长比例（保持屈肘姿态，Gloria 手臂相对躯干
            # 比真人短，按躯干比例会够不着、把手臂拉直）；抬过肩线靠近脸时过渡到"肩→鼻"锚点，
            # 保证手到嘴、到下巴的相对位置。
            if self.body is not None and self.anchors is not None and self.arm_len is not None                     and sh is not None and el is not None and wr is not None:
                clav = self.b[clav_name]
                S = clav["head"] + o[clav_name].col[1] * (self.b[f"Bone_{s}_UpperArm"]["head"] - clav["head"]).length
                l1, l2 = self.seg_len[s]
                k_arm = (l1 + l2) / sum(self.arm_len[s])
                W_arm = S + (wr - sh) * k_arm
                E_arm = S + (el - sh) * k_arm
                W_face = self.to_gloria(wr)
                h = (wr.z - sh.z) / self.body["sw"]
                t = self._clamp((h - FACE_BLEND[0]) / (FACE_BLEND[1] - FACE_BLEND[0]), 0.0, 1.0)
                t = t * t * (3.0 - 2.0 * t)
                W = self.clear_body(W_arm.lerp(W_face, t))
                E, W = self.arm_ik(s, S, W, E_arm)
                if E is not None:
                    sh, el, wr = S, E, W

            # 上臂：方向 + 弯曲平面
            ua_name = f"Bone_{s}_UpperArm"
            o_des = None
            if sh is not None and el is not None:
                ua = el - sh
                if wr is not None and ua.cross(wr - el).length > 0.2 * ua.length * (wr - el).length:
                    o_des = two_axis(self.b[ua_name]["M"], ax["ua"], ax["ua_bend"], ua, ua.cross(wr - el))
                if o_des is None:
                    o_des = swing(self._cur(ua_name, o), ua)
            self._set(ua_name, o, basis, o_des)

            # 前臂：对准方向，再分担手掌的一部分内外旋（见下）
            fa_name = f"Bone_{s}_Forearm"
            hand_name = f"Bone_{s}_Hand"
            fa_des = swing(self._cur(fa_name, o), wr - el) if (el is not None and wr is not None) else None

            # 手掌：腕→中指根 + 小指根→食指根
            h = fr.hand(ids["hand"], ids["wrist"], self.palm_ref[s])
            o_des = None
            if h is not None and self._palm_frame(s, h, ax) is not None:
                o_des = two_axis(self.b[hand_name]["M"], ax["palm_primary"], ax["palm_lateral"],
                                 h[9] - h[0], h[5] - h[17])
            # 手掌朝向一帧跳太多（>45°）多半是手侧对镜头时的误判：先保持，最多 FLIP_HOLD 帧；
            # 持续更久才当作真实翻掌接受（之后仍按每帧限速转过去）。
            prev_w = self.prev_hand_world.get(s)
            if o_des is not None and prev_w is not None and self.limit:
                jump = math.degrees(prev_w.to_quaternion().rotation_difference(o_des.to_quaternion()).angle)
                if jump > FLIP_JUMP_DEG and self.flip_hold.get(s, 0) < FLIP_HOLD:
                    self.flip_hold[s] = self.flip_hold.get(s, 0) + 1
                    o_des = None
                else:
                    self.flip_hold[s] = 0

            # 前臂旋前/旋后：手相对前臂绕骨轴的扭转，FOREARM_TWIST 份给前臂，
            # 否则全压在腕上，蒙皮会在手腕处"拧麻花"。手没数据时沿用上一帧的分担量。
            if fa_des is not None:
                twist = self.prev_twist.get(s, 0.0)
                if o_des is not None:
                    saved = o.get(fa_name)
                    o[fa_name] = fa_des
                    q = (self._cur(hand_name, o).inverted() @ o_des).to_quaternion()
                    if saved is None:
                        del o[fa_name]
                    else:
                        o[fa_name] = saved
                    tw = 2.0 * math.atan2(q.y, q.w)
                    tw = (tw + math.pi) % (2.0 * math.pi) - math.pi
                    # 连续展开：翻掌接近 180° 时别在 ±180° 处换号（否则前臂一帧内反拧 250°）
                    prev_total = self.prev_total_twist.get(s)
                    if prev_total is not None:
                        tw += 2.0 * math.pi * round((prev_total - tw) / (2.0 * math.pi))
                    if abs(tw) > TWIST_MAX:
                        # 超过前臂能拧的范围：说明源数据连续转过头了，折回最短角
                        tw = (tw + math.pi) % (2.0 * math.pi) - math.pi
                    self.prev_total_twist[s] = tw
                    twist = FOREARM_TWIST * tw
                self.prev_twist[s] = twist
                fa_des = fa_des @ Matrix.Rotation(twist, 3, "Y")
            self._set(fa_name, o, basis, fa_des)
            # 掌面不可信时 o_des 为空 → _set 沿用上一帧，手不会翻过去
            self._set(hand_name, o, basis, o_des)
            self.prev_hand_world[s] = o[hand_name].copy()

            # 屈伸轴取"已经限速后的手骨朝向"，和渲染出来的手是同一个坐标系；
            # 直接用源掌面会在手快速转动/侧对镜头时滞后，限位就限不住。
            # 静止骨架空间的向量 → 当前姿态：先乘静止矩阵的逆回到手骨局部，再乘当前朝向
            hand_rot = o[hand_name] @ self.b[hand_name]["M"].inverted()
            hinge = (hand_rot @ ax["hinge"]).normalized()
            palm_n = (hand_rot @ ax["palm_normal"]).normalized()

            # 手指：掌骨随手掌，指节逐段对准并限位
            for finger, chain in FINGER_CHAINS.items():
                if finger != "0":
                    meta = f"Bone_{s}_Finger{finger}"
                    o[meta] = self._cur(meta, o)
                for level, (bone_suffix, i0, i1) in enumerate(chain):
                    name = f"Bone_{s}_{bone_suffix}"
                    o_des = None
                    if h is not None and (h[i1] - h[i0]).length > 1e-6:
                        d = self._smooth(name, h[i1] - h[i0])
                        parent = self.b[name]["parent"]
                        p = o[parent].col[1] if parent in o else self._cur(name, o).col[1]
                        d = self._limit_finger(d, p, hinge, palm_n,
                                               thumb=(finger == "0"), level=level)
                        o_des = swing(self._cur(name, o), d)
                    self._set(name, o, basis, o_des)
        return basis


# ---------------------------------------------------------------- 词条

def trim_leading_idle(frames: list, y_aspect: float, keep: int = 3, thresh: float = 0.08) -> int:
    """开头双手都没动的帧数（按校正后的肩宽单位，腕点相对第 0 帧位移 < thresh）。只裁开头。"""
    def wrists(f):
        return [(f[i * 4], f[i * 4 + 1] * y_aspect) for i in (15, 16)]
    w0 = wrists(frames[0])
    for t, f in enumerate(frames):
        if any(math.hypot(a[0] - b[0], a[1] - b[1]) > thresh for a, b in zip(wrists(f), w0)):
            return max(0, t - keep)
    return 0


def build_action(gloss: str, frames: list, rest: dict, args: argparse.Namespace) -> tuple:
    arm_len = clip_arm_lengths(frames, args.y_aspect) if args.pose_z == 0 else None
    body_ref = clip_body_ref(frames, args.y_aspect) if args.pose_z == 0 else None
    rt = Retargeter(rest, args.finger_smooth, clip_palm_ref(frames, args.y_aspect), arm_len, body_ref)
    # 预热：片段开头若没认出手，先用后面第一帧有效数据把"上一帧姿态"填好，
    # 否则开头几帧会用 T 姿势的手，再一下跳到真实手型。预热不限速，结果丢弃。
    rt.limit = False
    for f in frames:
        rt.solve(Frame(f, args.y_aspect, args.z_scale, args.pose_z))
        if all(f"Bone_{s}_Hand" in rt.prev_basis for s in SIDES):
            break
    rt.limit = True
    animated = rest["animated"]
    body = bpy.data.actions.new(BODY_PREFIX + gloss)
    body.use_fake_user = True
    curves = {}
    for name in animated:
        for i in range(3):
            fc = body.fcurves.new(f'pose.bones["{name}"].rotation_euler', index=i, action_group=name)
            curves[(name, i)] = fc
    values = {k: [] for k in curves}
    prev_euler: dict[str, object] = {}
    for f in frames:
        basis = rt.solve(Frame(f, args.y_aspect, args.z_scale, args.pose_z))
        for name in animated:
            m = basis.get(name, Matrix.Identity(3))
            e = m.to_euler("ZXY", prev_euler[name]) if name in prev_euler else m.to_euler("ZXY")
            prev_euler[name] = e
            for i in range(3):
                values[(name, i)].append(e[i])
    n = len(frames)
    for key, fc in curves.items():
        fc.keyframe_points.add(n)
        co = []
        for t, v in enumerate(values[key]):
            co.extend((t + 1.0, v))
        fc.keyframe_points.foreach_set("co", co)
        for kp in fc.keyframe_points:
            kp.interpolation = "LINEAR"
        fc.update()

    face = bpy.data.actions.new(FACE_PREFIX + gloss)
    face.use_fake_user = True
    # 面部暂无数据：放一条恒为 0 的曲线，让 MMS-Player 的时长与重采样有据可依
    if rest["morphs"]:
        fc = face.fcurves.new(f'key_blocks["{rest["morphs"][0]}"].value', index=0)
        fc.keyframe_points.add(2)
        fc.keyframe_points.foreach_set("co", (1.0, 0.0, float(n), 0.0))
        fc.update()
    return body, face


def save_gloss(out_dict: Path, gloss: str, frames: list, rest: dict, args: argparse.Namespace) -> Path:
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.render.fps = int(round(args.source_fps))
    scene.render.fps_base = scene.render.fps / args.source_fps
    build_action(gloss, frames, rest, args)
    dst = out_dict / "signs" / "trimmed" / f"{gloss}.blend"
    dst.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.wm.save_as_mainfile(filepath=str(dst), check_existing=False, compress=True)
    return dst


def main() -> None:
    args = parse_args()
    mms_dir = Path(args.mms_player_dir).resolve()
    samples = Path(args.samples_dir).resolve()
    out_dict = Path(args.out_dict).resolve()
    rest = load_rest(mms_dir)
    manifest = json.loads((samples / "manifest.json").read_text(encoding="utf-8"))
    only = {s.strip() for s in args.only.split(",") if s.strip()}

    index = {"source_dir": str(samples), "mms_player_dir": str(mms_dir), "source_fps": args.source_fps,
             "y_aspect": args.y_aspect, "z_scale": args.z_scale, "pose_z": args.pose_z,
             "trim": not args.no_trim, "glosses": []}
    rest_frames = None
    for item in manifest["items"]:
        tid, gloss, fname = item["term_id"], item.get("gloss") or item["term_id"], item["file"]
        raw = (samples / fname).read_bytes()
        data = json.loads(raw.decode("utf-8"))
        frames = data["frames"]
        if any(len(f) < DIM for f in frames):
            print(f"[SKIP] {tid}: 帧维度不足 {DIM}", flush=True)
            continue
        if tid == args.rest_from:
            rest_frames = [frames[0]] * max(2, int(round(args.rest_seconds * args.source_fps)))
        if only and tid not in only:
            continue
        cut = 0 if args.no_trim else trim_leading_idle(frames, args.y_aspect)
        use = frames[cut:]
        dst = save_gloss(out_dict, gloss, use, rest, args)
        index["glosses"].append({
            "gloss": gloss, "term_id": tid, "zh": item.get("zh", ""), "file": fname,
            "source_sha256": hashlib.sha256(raw).hexdigest(),
            "frames_source": len(frames), "frames_trimmed_head": cut, "frames": len(use),
            "seconds": round((len(use) - 1) / args.source_fps, 3), "blend": str(dst.relative_to(out_dict)),
        })
        print(f"[OK] {tid} {gloss}: {len(frames)} 帧，裁掉开头 {cut} 帧 -> {dst}", flush=True)

    if rest_frames is not None:
        dst = save_gloss(out_dict, "REST", rest_frames, rest, args)
        index["glosses"].append({"gloss": "REST", "term_id": "", "zh": "（静止姿态）",
                                 "file": f"{args.rest_from}#frame0", "frames": len(rest_frames),
                                 "seconds": round((len(rest_frames) - 1) / args.source_fps, 3),
                                 "blend": str(dst.relative_to(out_dict))})
        print(f"[OK] REST: 取 {args.rest_from} 第 0 帧，{len(rest_frames)} 帧 -> {dst}", flush=True)
    else:
        print(f"[WARN] 没找到 {args.rest_from}，没有生成 REST 词条", flush=True)

    (out_dict / "index.json").write_text(json.dumps(index, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"[OK] 词典 {len(index['glosses'])} 个词条 -> {out_dict}", flush=True)


if __name__ == "__main__":
    try:
        main()
    except SystemExit as exc:
        if exc.code not in (0, None):
            print(f"[ERR] {exc.code}", flush=True)
            sys.exit(1)
