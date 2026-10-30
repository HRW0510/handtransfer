# player —— 宿主用的一行组件

**负责人：吴浩然**（语义上属于能力层，进杰/礼靖的页面嵌入它）

## 它解决什么

宿主拿到 `segments[]` 之后，要处理：按顺序播、视频 404 降级、播完恢复原流程。
这些逻辑不该让进杰和礼靖各写一遍——所以封成一个组件。

## 宿主怎么用（照抄即可）

```html
<div id="sign" style="min-height:240px"></div>
<script src="/path/to/sign-player.js"></script>
<script>
  const player = new SignPlayer(document.getElementById('sign'), {
    baseUrl: 'http://127.0.0.1:8000'      // 吴浩然的服务地址
  });

  // 打开开关
  async function turnOn() {
    const res = await fetch('http://127.0.0.1:8000/v1/text-to-sign', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 当前页面的文字, scene: 'course' })
    });
    const data = await res.json();
    await player.play(data.segments);      // 播完 resolve
  }

  // 关闭开关
  function turnOff() { player.stop(); }
</script>
```

## 设计约束（和契约一致）

- **零侵入**：服务挂了、视频没了，组件只会显示降级卡片，**不抛异常、不影响宿主业务**
- **自动降级**：`sign` → 视频失败 → `fingerspell` 卡片 → `subtitle`
- **可停止**：用户中途关开关，`stop()` 立刻停，`play()` 的 Promise 以 `stopped` 拒绝
- **无依赖**：一个 `<script>` 搞定，不要求宿主上框架

## 本地看效果

先起服务（`whr-algorithm/server/mock_t2s.py`），再双击 `demo.html`：

```powershell
start D:\handtransfer\whr-algorithm\player\demo.html
```

页面上有个"手语"开关——那就是全部交互。开关打开 → 请求服务 → 播放；关掉 → 回到纯文字。

## 待办

- [ ] 视频之间接缝优化（现在每段一个 `<video>`，段间约 100ms 空隙）
- [ ] 支持 `onProgress`，宿主可画进度条
- [ ] 术语卡（视频 + 白话解释 + 例子）独立组件
