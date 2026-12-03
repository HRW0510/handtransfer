"""Entirely fictional data; only used in harness-owned databases."""
import json
from pathlib import Path
from psycopg.types.json import Jsonb


def seed(db):
    fixture = json.loads((Path(__file__).resolve().parents[2] / 'docs/fixtures/classroom-v0.1.json').read_text(encoding='utf-8-sig'))
    with db.admin.transaction() as c:
        for uid in ('teacher-010c', 'student-010c', 'other-teacher'):
            c.execute('INSERT INTO user_mapping(id,provider,subject) VALUES (%s,\'fictional\',%s)', (uid, uid))
        for suffix in ('a', 'b'):
            course, lesson, page, room, pack = [f'{prefix}-{suffix}' for prefix in ('course','lesson','page','room','pack')]
            c.execute("INSERT INTO course(id,owner_teacher_id,title) VALUES (%s,'teacher-010c','Fictional course')", (course,))
            for uid, role in [('teacher-010c','teacher'), ('student-010c','student'), ('other-teacher','teacher')]:
                c.execute('INSERT INTO course_member(course_id,user_id,role) VALUES (%s,%s,%s)', (course,uid,role))
            c.execute("INSERT INTO lesson(id,course_id,title,planned_minutes) VALUES (%s,%s,'Lesson',30)", (lesson,course))
            c.execute("INSERT INTO file_metadata(id,lesson_id,filename,media_type,size_bytes,sha256,object_key) VALUES (%s,%s,'demo.pptx','application/octet-stream',1,%s,%s)", ('file-'+suffix,lesson,'0'*64,'file/'+suffix))
            c.execute("INSERT INTO deck_version VALUES (%s,%s,1,%s,'ready',now())", (lesson,'deck-'+suffix,'file-'+suffix))
            c.execute("INSERT INTO ppt_page(id,lesson_id,deck_id,deck_version,page_number,text,source_file_id) VALUES (%s,%s,%s,1,1,'Fictional page',%s)", (page,lesson,'deck-'+suffix,'file-'+suffix))
            c.execute("INSERT INTO page_region VALUES (%s,'region','text','Fictional page',0,0,1,1)", (page,))
            c.execute('INSERT INTO term VALUES (%s,%s,1)', ('term-'+suffix,course))
            c.execute("""INSERT INTO term_version(term_id,course_id,version,name,english,code,aliases,explanation,explanation_review,inclusion,sign_resource,created_by,reviewed_by,reviewed_at)
                VALUES (%s,%s,1,'Term','Term','x','[]','Fictional explanation','confirmed','included','{}','teacher-010c','teacher-010c',now())""", ('term-'+suffix,course))
            c.execute("INSERT INTO term_source VALUES (%s,1,%s,'region',1,'Fictional page')", ('term-'+suffix,page))
            c.execute("INSERT INTO term_review_audit VALUES (%s,%s,1,'teacher-010c','professional','confirmed',now())", ('review-'+suffix,'term-'+suffix))
            c.execute('INSERT INTO quiz VALUES (%s,%s,1)', ('quiz-'+suffix,lesson))
            c.execute("INSERT INTO quiz_version(quiz_id,lesson_id,version,title,instruction,content,code,steps) VALUES (%s,%s,1,'Old title','Read','Example','','[]')", ('quiz-'+suffix,lesson))
            c.execute('INSERT INTO quiz_page VALUES (%s,1,%s)', ('quiz-'+suffix,page))
            c.execute("""INSERT INTO classroom(id,course_id,lesson_id,teacher_id,status,deck_id,deck_version,current_ppt_page_id,term_pack_id,term_usage)
                VALUES (%s,%s,%s,'teacher-010c','not_started',%s,1,%s,%s,'[]')""", (room,course,lesson,'deck-'+suffix,page,pack))
            c.execute('INSERT INTO term_pack(id,classroom_id,lesson_id,frozen_at) VALUES (%s,%s,%s,now())', (pack,room,lesson))
            entry = dict(fixture['entities']['term_packs'][0]['entries'][0])
            entry.update(term_id='term-'+suffix,term_version=1)
            entry['explanation'] = 'Fictional explanation'
            entry['sources'] = [{'ppt_page_id':page,'deck_version':1,'region_id':'region','quote':'Fictional page'}]
            c.execute('INSERT INTO term_pack_entry VALUES (%s,%s,%s,%s,1,%s)', (room,pack,course,'term-'+suffix,Jsonb(entry)))
            c.execute('UPDATE classroom SET term_usage=%s WHERE id=%s', (Jsonb([{'term_id':'term-'+suffix,'state':'unseen'}]),room))
        # Another classroom in the SAME course/lesson: isolates cross-classroom checks.
        c.execute("""INSERT INTO classroom(id,course_id,lesson_id,teacher_id,status,deck_id,deck_version,current_ppt_page_id,term_pack_id,term_usage)
            VALUES ('room-c','course-a','lesson-a','teacher-010c','not_started','deck-a',1,'page-a','pack-c','[]')""")
        c.execute("INSERT INTO term_pack(id,classroom_id,lesson_id,frozen_at) VALUES ('pack-c','room-c','lesson-a',now())")
    return fixture


def publication(c, ident='pub-a', room='room-a'):
    c.execute("""INSERT INTO quiz_publication(id,classroom_id,lesson_id,quiz_id,quiz_version,content_snapshot,status,published_at)
        VALUES (%s,%s,'lesson-a','quiz-a',1,%s,'active',now())""", (ident,room,Jsonb({
        'id':'quiz-a','lesson_id':'lesson-a','version':1,'title':'Old title','instruction':'Read',
        'content':'Example','code':'','steps':[],'ppt_page_ids':['page-a'],
        'created_at':'2026-11-04T00:00:00Z','updated_at':'2026-11-04T00:00:00Z'})))


def caption(c, version=1):
    if version == 1:
        c.execute("INSERT INTO caption(classroom_id,id,current_text_version,version) VALUES ('room-a','cap',1,1)")
    else:
        c.execute("UPDATE caption SET current_text_version=%s,version=%s WHERE classroom_id='room-a' AND id='cap'", (version,version))
        c.execute("UPDATE sign_job SET status='obsolete' WHERE classroom_id='room-a' AND caption_id='cap'")
    c.execute("""INSERT INTO caption_revision VALUES ('room-a','cap',%s,'page-a',%s,'[]',%s,%s,now(),now())""",
        (version,'Text '+str(version),Jsonb({'status':'pending','source_text_version':version,'resource_id':None,'resource_version':None,'error_code':None}),version))
    c.execute("INSERT INTO sign_job(id,classroom_id,caption_id,text_version,status) VALUES (%s,'room-a','cap',%s,'queued')", ('job-'+str(version),version))
