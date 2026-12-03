import { expect, it } from 'vitest';
import { ClassroomApi, ClassroomController, modeOf, parseSnapshot, type Snapshot } from '../src/shared';
import { startHarness } from './harness';

it('real Python HTTP through Vite proxy: start → publish → student B → close → student A + actual feedback', async () => {
  const h = await startHarness();
  try {
    expect(await (await fetch(h.origin)).text()).toContain('/src/main.tsx');
    const teacher = new ClassroomApi('teacher-demo', h.origin + '/api/classroom/v1');
    const student = new ClassroomApi('student-demo', h.origin + '/api/classroom/v1');
    const get = async (api: ClassroomApi) => parseSnapshot(await api.snapshot('class-demo'), 'class-demo');
    const evidence: string[] = [];
    let s = await get(teacher);
    const original = teacher.prepare('class-demo', 'start', {}, s.version);
    await teacher.execute(original); s = await get(teacher); evidence.push(`start:${s.version}`);
    await teacher.execute(teacher.prepare('class-demo', 'quizzes/publish', { quiz_id: 'quiz-demo', quiz_version: 1 }, s.version));
    const b = await get(student); expect(modeOf(b)).toBe('B'); evidence.push(`student:${modeOf(b)}@${b.version}`);
    await teacher.execute(teacher.prepare('class-demo', 'quizzes/close', { publication_id: b.active_publication_id! }, b.version));
    const a = await get(student); expect(modeOf(a)).toBe('A'); evidence.push(`student:${modeOf(a)}@${a.version}`);
    await teacher.execute(original); expect((await get(student)).version).toBe(a.version);
    await student.execute(student.prepare('class-demo', 'feedback', { type: 'other', text: '真实代理反馈', ppt_page_id: a.current_ppt_page_id }, a.version));
    expect((await teacher.feedback('class-demo')).items[0].text).toBe('真实代理反馈');
    const batch = await student.events('class-demo', 0) as { events: unknown[] };
    expect(batch.events).toHaveLength(3);
    // Exercise the same application controller against real HTTP, including refresh recovery.
    const c = new ClassroomController(20, api => {
      const http = new ClassroomApi(api.user, h.origin + '/api/classroom/v1');
      return { snapshot: (cid, signal) => http.snapshot(cid, signal), events: (cid, after, signal) => http.events(cid, after, signal) };
    });
    try {
      c.connect('class-demo', 'student-peer');
      const waitFor = async (check: (s: Snapshot | null) => boolean) => {
        const until = Date.now() + 3000;
        while (!check(c.getSnapshot().snapshot)) { if (Date.now() > until) throw new Error('Controller sync timed out'); await new Promise(r => setTimeout(r, 20)); }
      };
      await waitFor(s => s?.version === 3);
      await teacher.execute(teacher.prepare('class-demo', 'quizzes/publish', { quiz_id: 'quiz-demo', quiz_version: 1 }, 3));
      await waitFor(s => !!s && modeOf(s) === 'B');
      c.refresh(); await waitFor(s => s?.version === 4);
      expect(modeOf(c.getSnapshot().snapshot!)).toBe('B');
    } finally { c.disconnect(); }
    console.log(`REAL PROXY ${h.origin} → ${h.target}: ${evidence.join(' → ')}; feedback persisted in mock memory; controller polling B verified`);
  } finally { await h.close(); }
}, 20000);
