import { useEffect, useState, useSyncExternalStore } from 'react';
import { ClassroomController, type MockUser } from './shared';
import { StudentClassroom } from './student';
import { TeacherClassroom } from './teacher';

// Application lifetime: only this root owns the connection.
export const classroom = new ClassroomController();

export function App() {
  const query = new URLSearchParams(location.search);
  const initial = query.get('user');
  const [user, setUser] = useState<MockUser>(initial === 'teacher-demo' || initial === 'student-peer' ? initial : 'student-demo');
  const [cid, setCid] = useState(query.get('classroom') === 'class-empty' ? 'class-empty' : 'class-demo');
  useSyncExternalStore(classroom.subscribe, classroom.getSnapshot);
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    params.set('user', user); params.set('classroom', cid);
    history.replaceState(null, '', `${location.pathname}?${params}${location.hash}`);
    classroom.connect(cid, user);
    return () => classroom.disconnect();
  }, [cid, user]);
  // Hide the previous scope immediately, before the effect connects the new identity.
  const current = classroom.classroomId === cid && classroom.api?.user === user;
  return <div className="classroom-root">
    <div className="classroom-root-toolbar" aria-label="本机 Mock 入口">
      <strong>本机 Mock · 虚构身份选择，非生产登录</strong>
      <label>本标签页身份 <select aria-label="虚构身份" value={user} onChange={e => setUser(e.target.value as MockUser)}>
        <option value="student-demo">学生 student-demo</option><option value="student-peer">学生 student-peer</option><option value="teacher-demo">教师 teacher-demo</option>
      </select></label>
      <label>课堂 <select aria-label="课堂" value={cid} onChange={e => setCid(e.target.value)}><option>class-demo</option><option>class-empty</option></select></label>
    </div>
    {current ? user === 'teacher-demo' ? <TeacherClassroom key={`${cid}:${user}`} controller={classroom}/> : <StudentClassroom key={`${cid}:${user}`} controller={classroom}/> : <p className="classroom-root-loading" role="status">正在连接所选课堂…</p>}
  </div>;
}
