-- Issue #230: a consolidation question counts as asked only when the AI reports that it
-- asked the person in the conversation (POST /api/memory/consolidation/questions/:id/asked).
-- Until now every session start that merely put the question into the AI's context bumped
-- `asked_count`, so open questions may carry counts nobody was asked for, and the daily job
-- would archive their memories 14 days after the last showing. Start every open question
-- from zero; answered ones keep their history.
UPDATE consolidation_questions
   SET asked_count = 0, last_asked_at = NULL
 WHERE answered_at IS NULL;
