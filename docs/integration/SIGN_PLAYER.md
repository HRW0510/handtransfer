# 共享 SignPlayer 接入指南

## 组件与配置

把本目录的 `SignPlayer.tsx` 与对应宿主示例放在同一个 React/TypeScript 源码目录，从 `./SignPlayer` 导入。两个宿主可共用同一个模块或仓库路径别名。浏览器页面真正播放使用服务端 `/player/sign-embed.html`，Gloria、Three.js、动画文件都由同一服务提供。React 只负责嵌入和回调。`serviceUrl` 传服务的 HTTP(S) origin，客户端渲染。示例在宿主现有 React 环境使用。

```tsx
import {SignPlayer} from './SignPlayer';
export function LectureStage({id,origin}:{id:string;origin:string}) {
  return <SignPlayer serviceUrl={origin} contentId={id} autoplay={false}
    showSubtitle={true} speed={1} onEnded={()=>console.log('本段播完')}
    onError={e=>console.warn(e.code,e.message)} />;
}
```

`contentId` 来自 generate。`onReady` 携带 `{seconds,coverage,warnings}`，表示浏览器已经载入真实角色和动作。`onPlay` 涵盖开始、继续和重播后的播放状态。另有 `onPause`、`onEnded`、`onError`。播放结束只表示本段结束。默认字幕和自动播放取内容清单设置，显式 props 优先。全缺词时默认不自动播放。`speed` 可选 0.5、0.75、1、1.25。上述 props 改变 iframe URL 时会重新加载播放器；学员直接用播放器内控件调速和拖动进度可保持当前内容。全屏依赖浏览器授权及用户点击。

## 原生 HTML / Vue / 其他宿主

无需单独构建播放器。以下代码可放入已通过 HTTP(S) 打开的普通页面。把服务地址改为自己能访问的机器。

```html
<iframe id="sign" title="手语讲解" width="100%" height="480" allowfullscreen></iframe>
<p id="original">你好，谢谢。再见。</p><p id="notice" role="status"></p>
<script type="module">
const origin='http://127.0.0.1:18260';
const frame=document.getElementById('sign');
const notice=document.getElementById('notice');
let id;
window.addEventListener('message',e=>{
  if(e.origin!==origin || e.source!==frame.contentWindow || e.data?.channel!=='signcore.v1' || e.data.contentId!==id) return;
  if(e.data.type==='error') notice.textContent=e.data.detail.message;
  if(e.data.type==='ready') notice.textContent=e.data.detail.warnings.map(w=>'暂无动作：'+w.text).join('、');
});
try {
  const text=document.getElementById('original').textContent;
  const r=await fetch(origin+'/api/sign/v1/generate',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({text,context:{source:'course'}})});
  const envelope=await r.json();
  if(!envelope.success) throw new Error(envelope.error.message);
  id=envelope.data.content_id;
  frame.src=origin+'/player/sign-embed.html?'+new URLSearchParams({id,parentOrigin:location.origin});
} catch(e) { notice.textContent=e.message; }
</script>
```

控件提供播放、暂停、继续、停止、重播、倍速、按秒跳转和全屏。时间线取真实动作行，字幕在下一动作的起始帧切换。原生事件格式为 `{channel:'signcore.v1',contentId,type,detail}`。宿主切段时应立即卸载旧 iframe、作废旧生成响应。移除 iframe 会释放该页面的播放上下文。原生宿主可按 React 示例中的 AbortController 做请求隔离。保留原文可在服务完全离线时继续教学或提交文件。

## 同学 A · 课程

使用 `course-integration.example.tsx` 中的 `CourseKnowledge`，传 serviceUrl、lessonId 和当前知识点原文。示例切换知识点或原文后卸载上一段，忽略已取消请求。示例把 ID 保存于组件状态。如宿主有课程记录，可用 `generateSign` 返回值按「课程、知识点、原文版本、服务地址」缓存，复用时传给 `SignPlayer`。生成失败显示原文与重试。缺词原因随清单和 ready 事件返回。演示可用「你好，谢谢。再见。」。

## 同学 B · 任务

使用 `delivery-integration.example.tsx` 中的 `TaskGuidance`，传 serviceUrl、taskId、steps 字符串数组。按任务版本挂载 `key={taskId+':'+revision}`。每步用 delivery 场景单独生成，切换步骤或修订正文会换掉旧播放器，当前步骤可在播放器内重播。可先用「你好，请提交任务。」验证动作与缺词并存，再用真实业务文字。需要持久化时使用「任务、版本、步骤、原文版本、服务地址」键。上传、提交和审核沿用宿主自己的状态；手语报错在讲解区处理。
