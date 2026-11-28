import * as React from 'react';
import {SignText} from './SignPlayer';
export function TaskGuidance({serviceUrl,taskId,steps}:{serviceUrl:string;taskId:string;steps:string[]}) {
  const [selected,setSelected]=React.useState(0);
  if(!steps.length) return <p>暂无任务指导文字</p>;
  const i=Math.min(selected,steps.length-1);
  return <section><label>任务步骤 <select value={i} onChange={e=>setSelected(Number(e.target.value))}>{steps.map((_,j)=><option key={j} value={j}>第 {j+1} 步</option>)}</select></label>
    <SignText key={JSON.stringify([serviceUrl,taskId,i,steps[i]])} source="delivery" recordId={taskId} serviceUrl={serviceUrl} text={steps[i]}/></section>;
}
