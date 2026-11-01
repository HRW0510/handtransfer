# player —— 播放器（宿主嵌进去的那一块）

**负责人：吴浩然**（语义上属于能力层，进杰/礼靖的页面嵌它）

> 服务器只给数据（`segments[]`），**怎么播、播不出来怎么办**都在这里。
> 不该让进杰和礼靖各写一遍。

---

## 两个播放器，别搞混

| 文件 | 播什么 | 用在哪 |
|---|---|---|
| `skeleton-player.js` | **骨架动画**（258 维关键点 → Canvas） | 我们自己录的数据；老师要的"动画" |
| `sign-player.js` | **视频**（`media/<scene>/<GLOSS>.mp4`） | 有真人视频时；没有就降级 |

两个都**零依赖**，一个 `<script>` 引进去就能用。

---

## 骨架播放器怎么用

```html
<canvas id="sign" width="600" height="600"></canvas>
<script src="/path/to/skeleton-player.js"></script>
<script>
  const player = new SkeletonPlayer(document.getElementById('sign'));
  await player.load('./samples/C001.json');   // 或 player.play(json)
</script>
```

本地看效果（最省事）：

```powershell
cd D:\handtransfer
# 看动画：直接双击 player\手语演示.html（不需要服务）
```

服务起在 `8000`（`sign-bridge-mock`，同时提供接口和静态文件），演示页地址是：

**`http://127.0.0.1:8000/player/skeleton-demo.html`**

> 注意路径里有 `player/`——静态文件是从**仓库根目录**起的，少写这一段就是 404。切到旧样本看：`.../player/skeleton-demo.html?dir=samples_old`

演示页上的东西：

- 动作下拉列表（中文名 + 编号，来自 `samples/manifest.json`）
- 键盘：`空格` 播放 / `← →` 切动作
- 速度滑块 0.5–2x
- HUD 显示帧数、时长

> `manifest.json` 由 `export_skeleton.py --samples` 生成。**每导出一个新动作，都要重跑一次导出**，列表才会更新。

---

## 视频播放器怎么用

```html
<div id="sign"></div>
<script src="/path/to/sign-player.js"></script>
<script>
  const player = new SignPlayer(document.getElementById('sign'), {
    baseUrl: 'http://127.0.0.1:8000'
  });
  const res = await fetch('http://127.0.0.1:8000/v1/text-to-sign', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 当前页面的文字, scene: 'course' })
  });
  await player.play((await res.json()).segments);   // 播完 resolve
</script>
```

---

## 设计约束（和契约一致）

- **零侵入**：服务挂了、数据没了，只显示降级卡片，**不抛异常、不影响宿主业务**
- **自动降级**：`sign` → 视频失败 → `fingerspell` 卡片 → `subtitle`
- **可停止**：关开关立刻停，`play()` 的 Promise 以 `stopped` 拒绝
- **无依赖**：不要求宿主上框架
- **不保存**：播放只读数据，不写任何文件

---

## 自测

```powershell
node .\whr-algorithm\player\_selftest.js
```

用假 canvas 跑三个动作，检查 NaN 和绘制调用。改渲染代码后跑一次。

---

## 待办

- [ ] 表情层：眉毛、嘴型、头部倾斜（NMM 的第一版）
- [ ] 视频段之间接缝（现在每段一个 `<video>`，约 100ms 空隙）
- [ ] `onProgress` 回调，宿主可画进度条
- [ ] 术语卡（视频 + 白话解释 + 例子）独立组件
