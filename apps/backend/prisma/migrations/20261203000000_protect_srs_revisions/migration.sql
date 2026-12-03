BEGIN;
CREATE FUNCTION reject_question_revision_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Question revisions are immutable';
END;
$$;
CREATE TRIGGER question_revisions_immutable BEFORE UPDATE OR DELETE ON question_revisions
FOR EACH ROW EXECUTE FUNCTION reject_question_revision_mutation();

-- Restoring previously studied content creates another numbered version.
DROP INDEX "question_revisions_questionId_contentHash_key";
CREATE UNIQUE INDEX "question_revisions_id_questionId_key" ON question_revisions (id, "questionId");
ALTER TABLE question_srs_progress DROP CONSTRAINT "question_srs_progress_revisionId_fkey",
  ADD FOREIGN KEY ("revisionId", "questionId") REFERENCES question_revisions(id, "questionId") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE srs_review_events DROP CONSTRAINT "srs_review_events_revisionId_fkey",
  ADD FOREIGN KEY ("revisionId", "questionId") REFERENCES question_revisions(id, "questionId") ON DELETE RESTRICT ON UPDATE CASCADE;
COMMIT;
