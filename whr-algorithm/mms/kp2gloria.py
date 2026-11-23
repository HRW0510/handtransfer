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
# 每帧最大转角（30 fps 下 20° ≈ 600°/s）。超过就分几帧追上，防止单帧闪跳。
MAX_STEP_DEG = {"arm": 25.0, "hand": 20.0, "finger": 30.0}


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
    ap.add_argument("--z-scale", type=float, default=1.0, help="深度 z 的系数（单目深度噪声大时可调小）")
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
    return {"bones": rest, "animated": animated, "morphs": morphs}


# ---------------------------------------------------------------- 关键点 → 世界方向

class Frame:
    """一帧 258 维关键点，按 Gloria 世界坐标取点。"""

    def __init__(self, f: list, y_aspect: float, z_scale: float):
        self.f = f
        self.ay = y_aspect
        self.kz = z_scale

    def _w(self, x: float, y: float, z: float) -> Vector:
        return Vector((x, z * self.kz, -y * self.ay))

    def pose(self, i: int, min_vis: float = 0.3) -> Vector | None:
        o = i * 4
        if self.f[o + 3] < min_vis:
            return None
        return self._w(self.f[o], self.f[o + 1], self.f[o + 2])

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
        return [self._w(*p) for p in pts]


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
    def __init__(self, rest: dict, finger_smooth: float, palm_ref: dict | None = None):
        self.b = rest["bones"]
        self.alpha = finger_smooth
        self.palm_ref = palm_ref or {"L": 0.0, "R": 0.0}
        self.limit = True
        self.prev_basis: dict[str, Matrix] = {}
        self.prev_dir: dict[str, Vector] = {}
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

    def solve(self, fr: Frame) -> dict[str, Matrix]:
        o: dict[str, Matrix] = {}
        basis: dict[str, Matrix] = {}
        for s, ids in SIDES.items():
            sh, el, wr = fr.pose(ids["shoulder"]), fr.pose(ids["elbow"]), fr.pose(ids["wrist"])
            ax = self.rest_axes[s]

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

            # 前臂：只对准方向
            fa_name = f"Bone_{s}_Forearm"
            o_des = swing(self._cur(fa_name, o), wr - el) if (el is not None and wr is not None) else None
            self._set(fa_name, o, basis, o_des)

            # 手掌：腕→中指根 + 小指根→食指根
            hand_name = f"Bone_{s}_Hand"
            h = fr.hand(ids["hand"], ids["wrist"], self.palm_ref[s])
            o_des = None
            if h is not None:
                o_des = two_axis(self.b[hand_name]["M"], ax["palm_primary"], ax["palm_lateral"],
                                 h[9] - h[0], h[5] - h[17])
            self._set(hand_name, o, basis, o_des)

            # 手指：掌骨随手掌，指节逐段对准
            for finger, chain in FINGER_CHAINS.items():
                if finger != "0":
                    meta = f"Bone_{s}_Finger{finger}"
                    o[meta] = self._cur(meta, o)
                for bone_suffix, i0, i1 in chain:
                    name = f"Bone_{s}_{bone_suffix}"
                    o_des = None
                    if h is not None and (h[i1] - h[i0]).length > 1e-6:
                        o_des = swing(self._cur(name, o), self._smooth(name, h[i1] - h[i0]))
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
    rt = Retargeter(rest, args.finger_smooth, clip_palm_ref(frames, args.y_aspect))
    # 预热：片段开头若没认出手，先用后面第一帧有效数据把"上一帧姿态"填好，
    # 否则开头几帧会用 T 姿势的手，再一下跳到真实手型。预热不限速，结果丢弃。
    rt.limit = False
    for f in frames:
        rt.solve(Frame(f, args.y_aspect, args.z_scale))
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
        basis = rt.solve(Frame(f, args.y_aspect, args.z_scale))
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
             "y_aspect": args.y_aspect, "z_scale": args.z_scale, "trim": not args.no_trim, "glosses": []}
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
