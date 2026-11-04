import { useEffect, useState, useSyncExternalStore } from 'react';
import { ClassroomController, clientMode, isClassroomUuid, requestIdentity, type MockUser } from './shared';
import { StudentClassroom } from './student';
import { TeacherClassroom } from './teacher';

// Application lifetime: only this root owns the connection. Mode is fixed at startup/build time.
export const classroom = new ClassroomController();
const mode = clientMode(import.meta.env.VITE_CLASSROOM_MODE);
const persistent = mode === 'persistent-development';

function initialUser(value: string | null): MockUser {
  if (persistent) return value === 'teacher-010c' || value === 'teacher-demo' ? 'teacher-demo' : 'student-demo';
  return value === 'teacher-demo' || value === 'student-peer' ? value : 'student-demo';
}
function initialClassroom(value: string | null) {
  if (persistent) return value && isClassroomUuid(value) ? value : '';
  return value === 'class-empty' ? 'class-empty' : 'class-demo';
}

export function App() {
  const query = new URLSearchParams(location.search);
  const [user, setUser] = useState<MockUser>(() => initialUser(query.get('user')));
  const [cid, setCid] = useState(() => initialClassroom(query.get('classroom')));
  const [classroomInput, setClassroomInput] = useState(query.get('classroom') ?? '');
  const [classroomError, setClassroomError] = useState('');
  useSyncExternalStore(classroom.subscribe, classroom.getSnapshot);
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    params.set('user', persistent ? requestIdentity(user, mode).value : user);
    if (cid) params.set('classroom', cid); else params.delete('classroom');
    history.replaceState(null, '', `${location.pathname}?${params}${location.hash}`);
    if (!cid) { classroom.disconnect(); return; }
    classroom.connect(cid, user, mode);
    return () => classroom.disconnect();
  }, [cid, user]);
  const identity = requestIdentity(user, mode);
  // Hide the previous scope immediately, before the effect connects the new identity.
  const current = !!cid && classroom.classroomId === cid && classroom.api?.user === user && classroom.api.mode === mode;
  function connectPersistentClassroom() {
    const value = classroomInput.trim();
    if (!isClassroomUuid(value)) {
      setCid(''); setClassroomError('请输入045演示启动JSON中的有效 classroom UUID；课堂列表接口不存在，不会猜测或自动发现课堂。');
      return;
    }
    setClassroomError(''); setCid(value);
  }
  return <div className={`classroom-root classroom-root-${mode}`}>
    <div className="classroom-root-toolbar" aria-label={persistent ? '持久化开发入口' : '本机 Mock 入口'}>
      <strong>{persistent ? '持久化开发后端 · 仅两名开发身份，非生产登录 / WS / 实际媒体' : '本机 Mock · 虚构身份选择，非生产登录'}</strong>
      <label>本标签页身份 <select aria-label={persistent ? '开发身份' : '虚构身份'} value={user} onChange={e => setUser(e.target.value as MockUser)}>
        {persistent ? <><option value="student-demo">学生 student-010c</option><option value="teacher-demo">教师 teacher-010c</option></> : <><option value="student-demo">学生 student-demo</option><option value="student-peer">学生 student-peer</option><option value="teacher-demo">教师 teacher-demo</option></>}
      </select></label>
      <span>实际发送：{identity.header}: {identity.value}</span>
      {persistent ? <form className="classroom-root-classroom" onSubmit={e => { e.preventDefault(); connectPersistentClassroom(); }}>
        <label>真实课堂 UUID <input aria-label="真实课堂 UUID" value={classroomInput} onChange={e => setClassroomInput(e.target.value)} placeholder="045 演示输出的 classroom" autoComplete="off" spellCheck={false}/></label>
        <button type="submit">连接课堂</button>
      </form> : <label>课堂 <select aria-label="课堂" value={cid} onChange={e => setCid(e.target.value)}><option>class-demo</option><option>class-empty</option></select></label>}
      {persistent && <span>目标：同源 /api/classroom/v1（默认代理 127.0.0.1:8010）</span>}
    </div>
    {persistent && !cid && <p className="classroom-root-loading" role="alert">{classroomError || '持久化开发模式需要045演示输出的 classroom UUID；尚未发起课堂轮询。请在上面输入并连接。'}</p>}
    {persistent && classroomError && cid && <p className="classroom-root-loading" role="alert">{classroomError}</p>}
    {current ? user === 'teacher-demo' ? <TeacherClassroom key={`${mode}:${cid}:${user}`} controller={classroom}/> : <StudentClassroom key={`${mode}:${cid}:${user}`} controller={classroom}/> : cid ? <p className="classroom-root-loading" role="status">正在连接所选课堂…</p> : null}
  </div>;
}
