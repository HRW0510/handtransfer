import * as React from 'react';

type Source = 'course' | 'delivery';
type Failure = {code: string; message: string};
type Ready = {seconds: number; coverage: 'full'|'partial'|'empty'; warnings: {code:string;text:string;reason:string}[]};
type Props = {serviceUrl:string; contentId:string; autoplay?:boolean; showSubtitle?:boolean; speed?:0.5|0.75|1|1.25;
  onReady?:(detail:Ready)=>void; onPlay?:()=>void; onPause?:()=>void; onEnded?:()=>void; onError?:(error:Failure)=>void};

export function SignPlayer(props: Props) {
  const frame = React.useRef<HTMLIFrameElement>(null);
  const origin = new URL(props.serviceUrl).origin;
  const src = new URL('/player/sign-embed.html',origin);
  src.searchParams.set('id',props.contentId);
  if(typeof window !== 'undefined') src.searchParams.set('parentOrigin',window.location.origin);
  if(props.autoplay !== undefined) src.searchParams.set('autoplay',props.autoplay?'1':'0');
  if(props.showSubtitle !== undefined) src.searchParams.set('subtitle',props.showSubtitle?'1':'0');
  if(props.speed !== undefined) src.searchParams.set('speed',String(props.speed));
  React.useEffect(()=>{
    function receive(e:MessageEvent) {
      if(e.origin!==origin || !frame.current || e.source!==frame.current.contentWindow) return;
      const m=e.data;
      if(m?.channel!=='signcore.v1' || m.contentId!==props.contentId) return;
      switch(m.type) {
        case 'ready': props.onReady?.(m.detail); break;
        case 'play': props.onPlay?.(); break;
        case 'pause': props.onPause?.(); break;
        case 'ended': props.onEnded?.(); break;
        case 'error': props.onError?.(m.detail); break;
      }
    }
    window.addEventListener('message',receive);
    return ()=>window.removeEventListener('message',receive);
  },[origin,props]);
  return <iframe key={src.href} ref={frame} src={src.href} title="手语讲解" allow="fullscreen" allowFullScreen style={{width:'100%',height:480,border:0}}/>;
}

/** Use the returned ID in the host's own data store, indexed by text revision and source. */
export async function generateSign(serviceUrl:string,text:string,context:{source:Source;course_id?:string;lesson_id?:string;task_id?:string},signal?:AbortSignal):Promise<string> {
  const res=await fetch(new URL('/api/sign/v1/generate',serviceUrl),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({text,context}),signal});
  const result=await res.json();
  if(!res.ok || !result.success) throw new Error(result.error?.message || `HTTP ${res.status}`);
  return result.data.content_id;
}

/** Mount with a React key containing the host record revision and text to stop the old frame immediately. */
export function SignText({serviceUrl,text,source,recordId}:{serviceUrl:string;text:string;source:Source;recordId:string}) {
  const [id,setId]=React.useState('');
  const [error,setError]=React.useState('');
  const [attempt,retry]=React.useReducer((n:number)=>n+1,0);
  React.useEffect(()=>{
    const controller=new AbortController();
    setId(''); setError('');
    generateSign(serviceUrl,text,source==='course'?{source,lesson_id:recordId}:{source,task_id:recordId},controller.signal)
      .then(value=>{if(!controller.signal.aborted)setId(value);})
      .catch(e=>{if(!controller.signal.aborted)setError(String(e.message));});
    return ()=>controller.abort();
  },[serviceUrl,text,source,recordId,attempt]);
  return <section aria-label="手语讲解"><p>{text}</p>{error ? <p role="alert">{error} <button type="button" onClick={retry}>重试手语讲解</button></p> : id ? <SignPlayer serviceUrl={serviceUrl} contentId={id} onError={e=>setError(e.message)}/> : <p role="status">正在生成手语…</p>}</section>;
}
