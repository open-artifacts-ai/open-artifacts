-- oa:additive-reviewed
-- oa:verify On populated and empty fixtures, compare existing rows before and after. Only a fixture with own_words_answer rows gains the user_words_mirror_backfill marker. Running the backfill marks legacy mirror replies in the DO and deletes their duplicate typed_comment rows from user_words without affecting plain typed comments.
INSERT INTO settings(key, value)
SELECT 'user_words_mirror_backfill', ''
WHERE EXISTS (SELECT 1 FROM user_words WHERE kind = 'own_words_answer');
