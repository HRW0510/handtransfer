import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ClassroomController, type MockUser } from '../shared';
import { StudentClassroom } from './index';

const controller = new ClassroomController();
function Preview() {
  const params = new URLSearchParams(location.search);
  const [user, setUser] = useState<MockUser>(params.get('user') === 'student-peer' ? 'student-peer' : 'student-demo');
  const [cid, setCid] = useState(params.get('classroom') === 'class-empty' ? 'class-empty' : 'class-demo');
  useEffect(() => { controller.connect(cid, user); return () => controller.disconnect(); }, [cid, user]);
  return <><div className="student-preview"><strong>Mock 独立预览</strong><label>虚构学生 <select aria-label="虚构学生" value={user} onChange={e => setUser(e.target.value as MockUser)}><option>student-demo</option><option>student-peer</option></select></label><label>课堂 <select aria-label="课堂" value={cid} onChange={e => setCid(e.target.value)}><option>class-demo</option><option>class-empty</option></select></label></div><StudentClassroom controller={controller} /></>;
}
createRoot(document.getElementById('root')!).render(<Preview />);

