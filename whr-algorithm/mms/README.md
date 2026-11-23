# whr-algorithm/mms —— 用 MMS-Player 播放真实手语动画（V0.1）

> 一句话：中文 → 现有服务切词 → MMS 表格 → **MMS-Player**（DFKI，Blender）合成 → 浏览器里 Gloria 数字人播放，字幕同步。
> 这里证明的是**工程链路**。打法是否正确、聋人能否看懂，**没有验证**；动作全部是 L0 自录、未审核。

## 链路

```
中文输入
  │  POST /v1/text-to-animation          （server/mock_t2s.py）
  ▼
translate()：切句 → 词表最长匹配 → segments（原有逻辑，未改）
  │
  ▼
bridge.py：segments → MMS 行
  开头 REST ─ 有动作的片段：<GLOSS> 100% ─ 没动作的片段：REST 停一段阅读时间 ─ 结尾 REST
  │
  ▼
MMS-Player：blender --background --python main.py -- --export-preview-json   （按内容哈希缓存）
  │  mms-preview JSON：每帧 63 根骨骼的变换 + 52 个面部形变权重 + 每行的帧区间
  ▼
player/mms-sign-player.js：套到 Gloria 上播放；按帧区间切字幕；播放/暂停/继续/停止/重播/完成事件
```

词典（MMS-Player 只认它自己的词典格式）由 `kp2gloria.py` 从 `player/samples/C001–C012.json` 生成：
把 258 维关键点重定向到 Gloria 骨架，每个词条存成 `dictionary/signs/trimmed/<GLOSS>.blend`。

## 文件

| 文件 | 作用 |
|---|---|
| `kp2gloria.py` | Blender 脚本：关键点 → MMS-Player 词典（12 个词条 + `REST` 静止姿态） |
| `bridge.py` | 片段 → MMS 表格 → 调 MMS-Player → 动画与时间轴；只用标准库 |
| `run_cases.py` | 回归：4 个固定用例真实合成并检查（状态、词条顺序、时间轴、骨骼确实在动、缺词段静止） |
| `../server/mock_t2s.py` | 新增 `POST /v1/text-to-animation`、`/mms-out/`、`/mms-character/gloria.glb`、`/mms-three/`；`/v1/health` 增加 `mms` 字段 |
| `../player/mms-sign-player.js` | 浏览器播放组件（ES module） |
| `../player/mms-demo.html` | 演示页 |
| `../player/mms-demo-cases.json` | 固定用例（演示页与回归脚本共用） |
| `../player/sign-stage.js` | 数字人主讲组件：字幕条、控制条、状态提示、按句队列（V0.2） |
| `../player/ui/signcore.css` | 统一视觉规范与组件样式（V0.2） |
| `../host-demo/course.html` | 课程学习页：目录 + 教学材料 + 数字人主讲（V0.2） |

`dictionary/`、`out/` 是生成物，已忽略，随时可重建。

## 准备（一次）

1. **Blender 4.2 LTS**（MMS-Player 要求 4.2；已验证 4.2.23）。下载 zip 解压即可，不用安装：
   `https://mirrors.tuna.tsinghua.edu.cn/blender/release/Blender4.2/blender-4.2.23-windows-x64.zip`
   （SHA256 `82e791475779a7342424a480bdde9a20b43710da9264c60346125aa16cd910cb`）
2. **MMS-Player 源码**：`https://github.com/DFKI-SignLanguage/MMS-Player`，放在仓库外或 `vendor/MMS-Player-main/`（已忽略）。
   用到它的 `main.py`、`player/`、`assets/`（Gloria 场景与 glb）、`WebGUI/static/vendor/three/`。
   **不需要**它的德国手语词典。
3. **Python 3.10+**（服务端与回归脚本只用标准库）。
   注意：本机仓库自带的便携 Python（`.tools/python312`）在新目录里写文件被系统拦截（`PermissionError: [WinError 5]`），改用系统 Python 即可。

## 生成词典

```bash
<blender.exe> --background --factory-startup --python-exit-code 1 --python whr-algorithm/mms/kp2gloria.py -- --mms-player-dir <MMS-Player 目录> --samples-dir whr-algorithm/player/samples --out-dict whr-algorithm/mms/dictionary
```

输出 13 个 `.blend` 与 `dictionary/index.json`（每个词条的来源文件、SHA256、帧数、裁掉的开头静止帧数）。

## 启动

```bash
python whr-algorithm/server/mock_t2s.py --port 8123 --blender-exe <blender.exe> --mms-player-dir <MMS-Player 目录>
```

打开 `http://127.0.0.1:8123/host-demo/course.html`（课程学习页）或 `http://127.0.0.1:8123/player/mms-demo.html`（句子试播）。启动横幅和 `/v1/health` 的 `mms` 字段会说明数字人是否可用、缺什么。

首次合成一句约 1.5–3 秒（Blender 后台运行），同一句再次请求直接命中缓存。

## 回归

```bash
python whr-algorithm/mms/run_cases.py --blender-exe <blender.exe> --mms-player-dir <MMS-Player 目录> --fresh --report run.json
```

`--fresh` 删掉缓存的动画，强制重新合成。全部通过时退出码 0。

## 接口

`POST /v1/text-to-animation`，请求体与 `/v1/text-to-sign` 相同。响应是 `/v1/text-to-sign` 的全部字段，再加：

```json
"animation": {
  "url": "/mms-out/<key>.preview.json",
  "fps": 30, "frame_count": 326, "seconds": 10.833,
  "rows": [
    {"gloss": "REST", "role": "lead", "seg": null, "start_frame": 1, "end_frame": 15},
    {"gloss": "HELLO", "role": "sign", "seg": 0, "start_frame": 26, "end_frame": 114},
    {"gloss": "REST", "role": "missing", "seg": 1, "reason": "not_in_vocab", "start_frame": 123, "end_frame": 158}
  ],
  "cached": false, "render_ms": 2100.0
}
```

`seg` 指向 `segments[]` 的下标；`role=missing` 的行带 `reason`（多一种 `no_mms_entry`：服务端有骨架 JSON，但词典里还没生成）。
数字人不可用时 `animation` 为 `null`，另给 `animation_error: {code, message}`，片段照常返回。

## 播放组件 API

```js
import { MmsSignPlayer } from './mms-sign-player.js';   // 页面需 importmap: three → /mms-three/...
const p = new MmsSignPlayer(container);
await p.init();
await p.load(res.animation.url, res.animation.rows);
p.play(); p.pause(); p.resume(); p.stop(); p.replay(); p.seek(t);
p.addEventListener('rowchange', e => e.detail.row);   // 字幕切换
p.addEventListener('ended', ...);                      // 播放完成（只在自然播完时触发一次）
// 另有 loaded / statechange / timeupdate；状态 idle → ready → playing ⇄ paused → ended，stop() → stopped
```

## 重定向的几个约定（来自数据核查）

- **左右**：12 个自录片段每一帧人的左肩都在画面右侧，采集没有镜像 → 人的左侧驱动 Gloria 的 `Bone_L_*`。
- **横纵比**：自录画面 1280×720，MediaPipe 的 x、y 分别按宽、高归一化。实测"躯干 ÷ 肩宽"中位数 2.9，正方形画面的数据集样本为 1.48，相差约 1.9 倍 → y 乘 9/16（`--y-aspect`）。
- **帧率**：`capture.py` 不控帧率，3 秒录得 88–89 帧，约 30 fps；JSON 里写的 15 不可信 → 词典按 30 fps（`--source-fps`）。
- **开头静止帧**：片段开头双手不动的帧裁掉（保留 3 帧），数量记在 `index.json`；原始 JSON 不动。
- 驱动的骨骼：上臂、前臂、手掌、指节。躯干、头、腿、锁骨保持静止姿态；面部无数据，全为 0。

## 许可边界

| 对象 | 许可 | 处理 |
|---|---|---|
| MMS-Player 代码 | GPL-3.0 | 不拷进本仓库；运行时以子进程调用，从其目录读取 |
| Gloria 角色与场景 | CC BY-NC-SA 4.0（Charamel GmbH / DFKI） | **只能非商业使用**；页面已署名；不拷进本仓库 |
| three.js（MMS-Player 自带） | MIT | 运行时从 MMS-Player 目录提供 |
| 动作数据 | 本项目自录 C001–C012（L0） | V0.1 只用这 12 个；NationalCSL-DP 衍生数据授权未确认，**没有使用** |

`mms-sign-player.js` 套用骨骼变换的写法参照了 MMS-Player WebGUI 的 `viewer3d.js`（同一数据格式的标准用法），没有拷贝其代码。是否需要按 GPL 处理，商用前请法务确认。

## 已知问题

见 `docs/dev/V0.1-MMS播放-交付说明.md`。
