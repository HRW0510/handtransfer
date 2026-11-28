const params = new URLSearchParams(location.search);
const id = params.get('id');
const parentOrigin = params.get('parentOrigin');
const el = id => document.getElementById(id);
function emit(type, detail = {}) {
  if (parent !== window && /^https?:\/\//.test(parentOrigin || '')) {
    parent.postMessage({channel:'signcore.v1', contentId:id, type, detail}, parentOrigin);
  }
}
function failed(code, message) {
  el('status').textContent = message;
  emit('error', {code,message});
}
async function start() {
  if (!/^[a-f0-9]{64}$/.test(id || '')) return failed('CONTENT_NOT_FOUND','内容 ID 无效');
  const response = await fetch('/api/sign/v1/content/' + id);
  const envelope = await response.json();
  if (!envelope.success) return failed(envelope.error.code,envelope.error.message);
  const content = envelope.data;
  const media = content.player;
  const subtitle = el('sub');
  subtitle.hidden = params.has('subtitle') ? params.get('subtitle') === '0' : !content.subtitle.enabled;
  subtitle.textContent = content.original_text;
  el('warn').textContent = content.warnings.length ? '缺少手语动作：' + content.warnings.map(w=>w.text).join('、') : '';
  const {MmsSignPlayer} = await import('./mms-sign-player.js');
  const p = new MmsSignPlayer(el('stage'),{characterUrl:media.character_url});
  p.addEventListener('rowchange', ({detail:{row}}) => {
    const cue = content.subtitle.segments.find(c=>c.seg===row?.seg);
    subtitle.textContent = cue?.text || '';
  });
  p.addEventListener('timeupdate', ({detail}) => {el('seek').value = String(detail.time);});
  p.addEventListener('statechange', ({detail:{state}}) => {
    el('toggle').textContent = state==='playing'?'暂停':state==='paused'?'继续':'播放';
    el('status').textContent = ({playing:'播放中',paused:'已暂停',ready:'可播放',stopped:'已停止',ended:'播放结束'})[state] || '';
    const event = {playing:'play',paused:'pause',stopped:'stop',ended:'ended'}[state];
    if (event) emit(event);
  });
  await p.load(media.asset_url,media.rows);
  el('seek').max = String(p.duration);
  for(const control of ['toggle','replay','stop','seek']) el(control).disabled = false;
  el('toggle').onclick = ()=>p.state==='playing'?p.pause():p.state==='paused'?p.resume():p.play();
  el('replay').onclick = ()=>p.replay();
  el('stop').onclick = ()=>p.stop();
  el('speed').onchange = ()=>p.setSpeed(Number(el('speed').value));
  el('seek').oninput = ()=>p.seek(Number(el('seek').value));
  el('full').onclick = async()=>{try{if(document.fullscreenElement) await document.exitFullscreen();else await document.body.requestFullscreen();}catch(e){failed('PLAYER_LOAD_FAILED','全屏不可用：'+e.message);}};
  document.addEventListener('visibilitychange',()=>{if(document.hidden && p.state==='playing')p.pause();});
  if(p.setSpeed(Number(params.get('speed')))) el('speed').value = String(p.speed);
  emit('ready',{seconds:p.duration,coverage:content.coverage,warnings:content.warnings});
  if ((params.has('autoplay') ? params.get('autoplay')==='1' : content.autoplay) && content.coverage!=='empty') p.play();
}
start().catch(e=>failed('PLAYER_LOAD_FAILED','手语加载失败：'+e.message));
