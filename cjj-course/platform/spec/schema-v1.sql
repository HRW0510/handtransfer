-- 010B / 2026-11-04 / PostgreSQL 16 / DRAFT: pending PM review.
-- Offline creation draft ONLY. Never run against an existing user database.
-- IDs are opaque text, supplied by application; no extensions required.
BEGIN;
CREATE SCHEMA classroom_v1;
SET LOCAL search_path = classroom_v1, public;
CREATE TABLE user_mapping (
 id text PRIMARY KEY, provider text NOT NULL, subject text NOT NULL,
 display_name text, disabled_at timestamptz, version bigint NOT NULL DEFAULT 1 CHECK(version>0),
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE(provider,subject)
);
CREATE TABLE course (
 id text PRIMARY KEY, owner_teacher_id text NOT NULL REFERENCES user_mapping(id), title text NOT NULL,
 version bigint NOT NULL DEFAULT 1 CHECK(version>0), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE course_member (
 course_id text NOT NULL REFERENCES course(id), user_id text NOT NULL REFERENCES user_mapping(id),
 role text NOT NULL CHECK(role IN ('teacher','student')), capabilities jsonb NOT NULL DEFAULT '[]', revoked_at timestamptz,
 version bigint NOT NULL DEFAULT 1 CHECK(version>0), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(course_id,user_id)
);
CREATE TABLE media_resource (
 resource_id text NOT NULL, resource_version bigint NOT NULL CHECK(resource_version>0), course_id text NOT NULL REFERENCES course(id),
 object_key text NOT NULL UNIQUE, media_type text NOT NULL, size_bytes bigint NOT NULL CHECK(size_bytes>=0),
 sha256 text NOT NULL CHECK(sha256 ~ '^[a-f0-9]{64}$'), created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(resource_id,resource_version)
);
CREATE TABLE lesson (
 id text PRIMARY KEY, course_id text NOT NULL REFERENCES course(id), title text NOT NULL, planned_minutes integer NOT NULL CHECK(planned_minutes>0),
 version bigint NOT NULL DEFAULT 1 CHECK(version>0), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE(course_id,id)
);
CREATE TABLE file_metadata (
 id text PRIMARY KEY, lesson_id text NOT NULL REFERENCES lesson(id), filename text NOT NULL, media_type text NOT NULL,
 size_bytes bigint NOT NULL CHECK(size_bytes>=0), sha256 text NOT NULL CHECK(sha256 ~ '^[a-f0-9]{64}$'), object_key text NOT NULL UNIQUE,
 version bigint NOT NULL DEFAULT 1 CHECK(version>0), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE(lesson_id,id)
);
CREATE TABLE deck_version (
 lesson_id text NOT NULL REFERENCES lesson(id), deck_id text NOT NULL, deck_version bigint NOT NULL CHECK(deck_version>0),
 source_file_id text NOT NULL, status text NOT NULL CHECK(status IN ('processing','ready','failed')),
 created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(deck_id,deck_version), UNIQUE(lesson_id,deck_id,deck_version),
 FOREIGN KEY(lesson_id,source_file_id) REFERENCES file_metadata(lesson_id,id)
);
CREATE TABLE ppt_import (
 id text PRIMARY KEY, lesson_id text NOT NULL REFERENCES lesson(id), file_id text NOT NULL,
 status text NOT NULL CHECK(status IN ('queued','processing','ready','failed')), deck_id text, deck_version bigint,
 error_code text, attempt integer NOT NULL DEFAULT 0, lease_until timestamptz,
 version bigint NOT NULL DEFAULT 1 CHECK(version>0), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(lesson_id,file_id) REFERENCES file_metadata(lesson_id,id),
 FOREIGN KEY(lesson_id,deck_id,deck_version) REFERENCES deck_version(lesson_id,deck_id,deck_version),
 CHECK((deck_id IS NULL)=(deck_version IS NULL)), CHECK(status<>'ready' OR deck_id IS NOT NULL), CHECK(status<>'failed' OR error_code IS NOT NULL)
);
CREATE TABLE ppt_page (
 id text PRIMARY KEY, lesson_id text NOT NULL, deck_id text NOT NULL, deck_version bigint NOT NULL,
 page_number integer NOT NULL CHECK(page_number>0), text text NOT NULL, source_file_id text NOT NULL,
 version bigint NOT NULL DEFAULT 1 CHECK(version>0), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 FOREIGN KEY(lesson_id,deck_id,deck_version) REFERENCES deck_version(lesson_id,deck_id,deck_version),
 FOREIGN KEY(lesson_id,source_file_id) REFERENCES file_metadata(lesson_id,id),
 UNIQUE(deck_id,deck_version,page_number), UNIQUE(lesson_id,deck_id,deck_version,id)
);
CREATE TABLE page_region (
 ppt_page_id text NOT NULL REFERENCES ppt_page(id), id text NOT NULL, kind text NOT NULL, text text NOT NULL,
 x numeric NOT NULL CHECK(x>=0), y numeric NOT NULL CHECK(y>=0), w numeric NOT NULL CHECK(w>=0), h numeric NOT NULL CHECK(h>=0),
 CHECK(x+w<=1 AND y+h<=1), PRIMARY KEY(ppt_page_id,id)
);
CREATE TABLE term (
 id text PRIMARY KEY, course_id text NOT NULL REFERENCES course(id), current_version bigint NOT NULL CHECK(current_version>0), UNIQUE(course_id,id)
);
CREATE TABLE term_version (
 term_id text NOT NULL, course_id text NOT NULL, version bigint NOT NULL CHECK(version>0),
 name text NOT NULL, english text NOT NULL, code text NOT NULL, aliases jsonb NOT NULL CHECK(jsonb_typeof(aliases)='array'), explanation text NOT NULL,
 explanation_review text NOT NULL CHECK(explanation_review IN ('pending','confirmed','rejected')),
 inclusion text NOT NULL CHECK(inclusion IN ('candidate','included','ignored','merged')), merged_into_id text, merged_into_version bigint,
 sign_resource jsonb NOT NULL CHECK(jsonb_typeof(sign_resource)='object'),
 created_by text NOT NULL REFERENCES user_mapping(id), reviewed_by text REFERENCES user_mapping(id), reviewed_at timestamptz,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(term_id,version), UNIQUE(course_id,term_id,version),
 FOREIGN KEY(course_id,term_id) REFERENCES term(course_id,id),
 CHECK((reviewed_by IS NULL)=(reviewed_at IS NULL)), CHECK(explanation_review<>'confirmed' OR reviewed_by IS NOT NULL),
 CHECK((inclusion='merged')=(merged_into_id IS NOT NULL)), CHECK((merged_into_id IS NULL)=(merged_into_version IS NULL)), CHECK(merged_into_id IS DISTINCT FROM term_id),
 FOREIGN KEY(course_id,merged_into_id,merged_into_version) REFERENCES term_version(course_id,term_id,version)
);
ALTER TABLE term ADD FOREIGN KEY(id,current_version) REFERENCES term_version(term_id,version) DEFERRABLE INITIALLY DEFERRED;
CREATE TABLE term_source (
 term_id text NOT NULL, term_version bigint NOT NULL, ppt_page_id text NOT NULL, region_id text NOT NULL, deck_version bigint NOT NULL CHECK(deck_version>0), quote text NOT NULL,
 PRIMARY KEY(term_id,term_version,ppt_page_id,region_id), FOREIGN KEY(term_id,term_version) REFERENCES term_version(term_id,version),
 FOREIGN KEY(ppt_page_id,region_id) REFERENCES page_region(ppt_page_id,id)
);
CREATE TABLE term_review_audit (
 id text PRIMARY KEY, term_id text NOT NULL, term_version bigint NOT NULL, actor_id text NOT NULL REFERENCES user_mapping(id),
 kind text NOT NULL CHECK(kind IN ('professional','sign_resource','comprehensibility')), decision text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), FOREIGN KEY(term_id,term_version) REFERENCES term_version(term_id,version)
);
CREATE TABLE quiz (
 id text PRIMARY KEY, lesson_id text NOT NULL REFERENCES lesson(id), current_version bigint NOT NULL CHECK(current_version>0), UNIQUE(lesson_id,id)
);
CREATE TABLE quiz_version (
 quiz_id text NOT NULL, lesson_id text NOT NULL, version bigint NOT NULL CHECK(version>0), title text NOT NULL,
 instruction text NOT NULL, content text NOT NULL, code text NOT NULL, steps jsonb NOT NULL CHECK(jsonb_typeof(steps)='array'),
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(quiz_id,version), UNIQUE(lesson_id,quiz_id,version),
 FOREIGN KEY(lesson_id,quiz_id) REFERENCES quiz(lesson_id,id)
);
ALTER TABLE quiz ADD FOREIGN KEY(id,current_version) REFERENCES quiz_version(quiz_id,version) DEFERRABLE INITIALLY DEFERRED;
CREATE TABLE quiz_page (
 quiz_id text NOT NULL, quiz_version bigint NOT NULL, ppt_page_id text NOT NULL REFERENCES ppt_page(id),
 PRIMARY KEY(quiz_id,quiz_version,ppt_page_id), FOREIGN KEY(quiz_id,quiz_version) REFERENCES quiz_version(quiz_id,version)
);
CREATE TABLE classroom (
 id text PRIMARY KEY, course_id text NOT NULL, lesson_id text NOT NULL, teacher_id text NOT NULL,
 status text NOT NULL CHECK(status IN ('not_started','live','ended')), started_at timestamptz, ended_at timestamptz,
 deck_id text NOT NULL, deck_version bigint NOT NULL, current_ppt_page_id text NOT NULL, term_pack_id text NOT NULL UNIQUE,
 active_quiz_id text, active_quiz_version bigint, active_publication_id text,
 version bigint NOT NULL DEFAULT 0 CHECK(version>=0), last_seq bigint NOT NULL DEFAULT 0 CHECK(last_seq=version), term_usage jsonb NOT NULL CHECK(jsonb_typeof(term_usage)='array'),
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE(id,lesson_id), UNIQUE(id,course_id), UNIQUE(id,term_pack_id),
 FOREIGN KEY(course_id,lesson_id) REFERENCES lesson(course_id,id), FOREIGN KEY(course_id,teacher_id) REFERENCES course_member(course_id,user_id),
 FOREIGN KEY(lesson_id,deck_id,deck_version,current_ppt_page_id) REFERENCES ppt_page(lesson_id,deck_id,deck_version,id),
 CHECK((active_quiz_id IS NULL)=(active_quiz_version IS NULL) AND (active_quiz_id IS NULL)=(active_publication_id IS NULL)),
 CHECK(status='live' OR active_publication_id IS NULL),
 CHECK((status='not_started' AND started_at IS NULL AND ended_at IS NULL) OR (status='live' AND started_at IS NOT NULL AND ended_at IS NULL) OR (status='ended' AND started_at IS NOT NULL AND ended_at IS NOT NULL AND ended_at>=started_at))
);
CREATE TABLE term_pack (
 id text PRIMARY KEY, classroom_id text NOT NULL UNIQUE, lesson_id text NOT NULL, frozen_at timestamptz NOT NULL,
 version bigint NOT NULL DEFAULT 1 CHECK(version=1), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE(classroom_id,id),
 FOREIGN KEY(classroom_id,lesson_id) REFERENCES classroom(id,lesson_id),
 FOREIGN KEY(classroom_id,id) REFERENCES classroom(id,term_pack_id) DEFERRABLE INITIALLY DEFERRED
);
ALTER TABLE classroom ADD FOREIGN KEY(id,term_pack_id) REFERENCES term_pack(classroom_id,id) DEFERRABLE INITIALLY DEFERRED;
CREATE TABLE term_pack_entry (
 classroom_id text NOT NULL, term_pack_id text NOT NULL, course_id text NOT NULL, term_id text NOT NULL, term_version bigint NOT NULL,
 entry_snapshot jsonb NOT NULL CHECK(jsonb_typeof(entry_snapshot)='object'), PRIMARY KEY(classroom_id,term_id), UNIQUE(classroom_id,term_id,term_version),
 FOREIGN KEY(classroom_id,term_pack_id) REFERENCES term_pack(classroom_id,id), FOREIGN KEY(classroom_id,course_id) REFERENCES classroom(id,course_id),
 FOREIGN KEY(course_id,term_id,term_version) REFERENCES term_version(course_id,term_id,version)
);
CREATE TABLE quiz_publication (
 id text PRIMARY KEY, classroom_id text NOT NULL, lesson_id text NOT NULL, quiz_id text NOT NULL, quiz_version bigint NOT NULL,
 content_snapshot jsonb NOT NULL CHECK(jsonb_typeof(content_snapshot)='object'), status text NOT NULL CHECK(status IN ('active','closed')),
 published_at timestamptz NOT NULL, closed_at timestamptz, version bigint NOT NULL DEFAULT 1 CHECK(version>0), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(classroom_id,id,quiz_id,quiz_version), FOREIGN KEY(classroom_id,lesson_id) REFERENCES classroom(id,lesson_id), FOREIGN KEY(lesson_id,quiz_id,quiz_version) REFERENCES quiz_version(lesson_id,quiz_id,version),
 CHECK((status='active' AND closed_at IS NULL) OR (status='closed' AND closed_at IS NOT NULL AND closed_at>=published_at))
);
CREATE UNIQUE INDEX one_active_publication ON quiz_publication(classroom_id) WHERE status='active';
ALTER TABLE classroom ADD FOREIGN KEY(id,active_publication_id,active_quiz_id,active_quiz_version) REFERENCES quiz_publication(classroom_id,id,quiz_id,quiz_version) DEFERRABLE INITIALLY DEFERRED;
CREATE TABLE caption (
 classroom_id text NOT NULL REFERENCES classroom(id), id text NOT NULL, current_text_version bigint NOT NULL CHECK(current_text_version>0),
 version bigint NOT NULL CHECK(version>0), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(classroom_id,id)
);
CREATE TABLE caption_revision (
 classroom_id text NOT NULL, caption_id text NOT NULL, text_version bigint NOT NULL CHECK(text_version>0), ppt_page_id text REFERENCES ppt_page(id),
 text text NOT NULL, term_refs jsonb NOT NULL CHECK(jsonb_typeof(term_refs)='array'), initial_sign jsonb NOT NULL,
 entity_version bigint NOT NULL CHECK(entity_version>0), created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL,
 PRIMARY KEY(classroom_id,caption_id,text_version), FOREIGN KEY(classroom_id,caption_id) REFERENCES caption(classroom_id,id)
);
ALTER TABLE caption ADD FOREIGN KEY(classroom_id,id,current_text_version) REFERENCES caption_revision(classroom_id,caption_id,text_version) DEFERRABLE INITIALLY DEFERRED;
CREATE TABLE sign_job (
 id text PRIMARY KEY, classroom_id text NOT NULL, caption_id text NOT NULL, text_version bigint NOT NULL,
 status text NOT NULL CHECK(status IN ('queued','processing','succeeded','failed','obsolete')),
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0), available_at timestamptz NOT NULL DEFAULT now(), lease_until timestamptz,
 provider_job_id text, error_code text, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(classroom_id,caption_id,text_version), FOREIGN KEY(classroom_id,caption_id,text_version) REFERENCES caption_revision(classroom_id,caption_id,text_version)
);
CREATE TABLE sign_result (
 id text PRIMARY KEY, classroom_id text NOT NULL, caption_id text NOT NULL, text_version bigint NOT NULL,
 source_text_version bigint NOT NULL, status text NOT NULL CHECK(status IN ('pending','available','failed','text_only')),
 resource_id text, resource_version bigint, error_code text, provider text NOT NULL, provider_event_id text NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(provider,provider_event_id), UNIQUE(classroom_id,caption_id,text_version,id), CHECK(source_text_version=text_version),
 CHECK((resource_id IS NULL)=(resource_version IS NULL)), CHECK(status<>'available' OR (resource_id IS NOT NULL AND resource_version>0)),
 FOREIGN KEY(classroom_id,caption_id,text_version) REFERENCES caption_revision(classroom_id,caption_id,text_version),
 FOREIGN KEY(resource_id,resource_version) REFERENCES media_resource(resource_id,resource_version)
);
CREATE TABLE caption_sign_current (
 classroom_id text NOT NULL, caption_id text NOT NULL, text_version bigint NOT NULL, result_id text NOT NULL,
 PRIMARY KEY(classroom_id,caption_id,text_version), FOREIGN KEY(classroom_id,caption_id,text_version) REFERENCES caption_revision(classroom_id,caption_id,text_version),
 FOREIGN KEY(classroom_id,caption_id,text_version,result_id) REFERENCES sign_result(classroom_id,caption_id,text_version,id)
);
CREATE TABLE feedback (
 id text PRIMARY KEY, classroom_id text NOT NULL REFERENCES classroom(id), author_id text NOT NULL REFERENCES user_mapping(id),
 ppt_page_id text REFERENCES ppt_page(id), caption_id text, caption_text_version bigint, term_id text, term_version bigint,
 type text NOT NULL CHECK(type IN ('explanation_unclear','sign_unclear','other')), text text NOT NULL CHECK(char_length(text) BETWEEN 1 AND 1000),
 status text NOT NULL CHECK(status IN ('open','resolved')), resolution text, resolved_by text REFERENCES user_mapping(id),
 version bigint NOT NULL DEFAULT 1 CHECK(version>0), created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 CHECK((caption_id IS NULL)=(caption_text_version IS NULL)), CHECK((term_id IS NULL)=(term_version IS NULL)),
 CHECK((status='open' AND resolution IS NULL AND resolved_by IS NULL) OR (status='resolved' AND resolution IS NOT NULL AND resolved_by IS NOT NULL)),
 FOREIGN KEY(classroom_id,caption_id,caption_text_version) REFERENCES caption_revision(classroom_id,caption_id,text_version),
 FOREIGN KEY(classroom_id,term_id,term_version) REFERENCES term_pack_entry(classroom_id,term_id,term_version)
);
CREATE TABLE feedback_audit (
 id text PRIMARY KEY, feedback_id text NOT NULL REFERENCES feedback(id), actor_id text NOT NULL REFERENCES user_mapping(id),
 from_version bigint NOT NULL, to_version bigint NOT NULL CHECK(to_version=from_version+1), old_status text NOT NULL, new_status text NOT NULL,
 resolution text NOT NULL, occurred_at timestamptz NOT NULL DEFAULT now(), UNIQUE(feedback_id,to_version)
);
CREATE TABLE idempotency_record (
 actor_id text NOT NULL REFERENCES user_mapping(id), scope text NOT NULL, key text NOT NULL, method text NOT NULL, path text NOT NULL,
 original_if_match text NOT NULL, fingerprint text NOT NULL, response_status integer NOT NULL, response_body jsonb NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz, PRIMARY KEY(actor_id,scope,key)
);
CREATE TABLE adapter_receipt (
 provider text NOT NULL, provider_event_id text NOT NULL, classroom_id text NOT NULL REFERENCES classroom(id), fingerprint text NOT NULL,
 result jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(provider,provider_event_id)
);
CREATE TABLE classroom_event (
 classroom_id text NOT NULL REFERENCES classroom(id), seq bigint NOT NULL CHECK(seq>0), version bigint NOT NULL CHECK(version=seq), event_id text NOT NULL UNIQUE,
 type text NOT NULL CHECK(type IN ('classroom_started','page_changed','quiz_published','quiz_closed','classroom_ended','caption_appended','caption_revised','sign_updated')),
 payload jsonb NOT NULL CHECK(jsonb_typeof(payload)='object' AND payload ? 'term_usage'), occurred_at timestamptz NOT NULL,
 PRIMARY KEY(classroom_id,seq)
);
CREATE TABLE outbox (
 classroom_id text NOT NULL, seq bigint NOT NULL, attempts integer NOT NULL DEFAULT 0 CHECK(attempts>=0), available_at timestamptz NOT NULL DEFAULT now(),
 lease_until timestamptz, delivered_at timestamptz, last_error text, PRIMARY KEY(classroom_id,seq),
 FOREIGN KEY(classroom_id,seq) REFERENCES classroom_event(classroom_id,seq)
);
CREATE INDEX members_by_user ON course_member(user_id,course_id) WHERE revoked_at IS NULL;
CREATE INDEX lessons_by_course ON lesson(course_id,id);
CREATE INDEX imports_pending ON ppt_import(status,lease_until) WHERE status IN ('queued','processing');
CREATE INDEX terms_by_course ON term(course_id,id);
CREATE INDEX quizzes_by_lesson ON quiz(lesson_id,id);
CREATE INDEX classrooms_by_lesson ON classroom(lesson_id,created_at,id);
CREATE INDEX feedback_by_classroom ON feedback(classroom_id,status,created_at,id);
CREATE INDEX feedback_by_author ON feedback(classroom_id,author_id,created_at,id);
CREATE INDEX sign_by_caption ON sign_result(classroom_id,caption_id,text_version,created_at);
CREATE INDEX sign_jobs_pending ON sign_job(available_at,lease_until) WHERE status IN ('queued','processing');
CREATE INDEX outbox_pending ON outbox(available_at,lease_until) WHERE delivered_at IS NULL;
CREATE INDEX idempotency_expiry ON idempotency_record(expires_at) WHERE expires_at IS NOT NULL;
-- Immutable history: application writes new rows; privileged migrations need separate role.
CREATE FUNCTION reject_history_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'immutable history: %', TG_TABLE_NAME; END;
$$;
DO $$ DECLARE t text; BEGIN
 FOREACH t IN ARRAY ARRAY['media_resource','ppt_page','page_region','term_version','term_source','term_review_audit','quiz_version','quiz_page','term_pack','term_pack_entry','caption_revision','sign_result','feedback_audit','classroom_event'] LOOP
  EXECUTE format('CREATE TRIGGER immutable_history BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION reject_history_mutation()',t);
 END LOOP;
END $$;
-- Publication content immutable; only lifecycle status/audit columns may change.
CREATE FUNCTION protect_publication_content() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF ROW(NEW.id,NEW.classroom_id,NEW.lesson_id,NEW.quiz_id,NEW.quiz_version,NEW.content_snapshot,NEW.published_at,NEW.created_at)
    IS DISTINCT FROM ROW(OLD.id,OLD.classroom_id,OLD.lesson_id,OLD.quiz_id,OLD.quiz_version,OLD.content_snapshot,OLD.published_at,OLD.created_at)
 THEN RAISE EXCEPTION 'immutable publication content'; END IF;
 RETURN NEW;
END;
$$;
CREATE TRIGGER publication_content BEFORE UPDATE ON quiz_publication FOR EACH ROW EXECUTE FUNCTION protect_publication_content();
COMMIT;
