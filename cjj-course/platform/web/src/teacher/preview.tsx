import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { ClassroomController } from '../shared';
import { TeacherClassroom } from './index';

const controller = new ClassroomController();
function Preview() {
  const [cid, setCid] = useState(new URLSearchParams(location.search).get('classroom') === 'class-empty' ? 'class-empty' : 'class-demo');
  useEffect(() => {
    controller.connect(cid, 'teacher-demo');
    return () => controller.disconnect();
  }, [cid]);
  return <><div className="teacher-preview-bar"><label>虚构教师 teacher-demo · 预览课堂 <select aria-label="预览课堂" value={cid} onChange={e => setCid(e.target.value)}><option>class-demo</option><option>class-empty</option></select></label><a href="/?user=student-demo" target="_blank" rel="noreferrer">打开原根页面学生联动</a></div><TeacherClassroom controller={controller}/></>;
}
createRoot(document.getElementById('root')!).render(<Preview/>);
