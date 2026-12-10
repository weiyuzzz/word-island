BEGIN;

INSERT INTO users (id, username, password_hash, role)
VALUES (1001, 'p0-migration-learner', 'fixture', 'user'),
       (1002, 'p0-migration-farmer', 'fixture', 'user');

INSERT INTO players (user_id, coins, xp, streak, best_streak, last_study_date, total_answered, total_correct)
VALUES (1001, 716, 540, 5, 9, '2026-12-09', 31, 26),
       (1002, 0, 0, 0, 0, NULL, 0, 0);

INSERT INTO decks (id, user_id, name) VALUES (1001, 1001, 'Migration fixture deck');
INSERT INTO words (id, user_id, deck_id, word, word_key, meaning)
VALUES (1001, 1001, 1001, 'orchard', 'orchard', '果园');

INSERT INTO word_progress
  (user_id, word_id, status, proficiency, streak, correct_count, wrong_count, interval_minutes, last_reviewed_at, next_review_at, weight, spell_streak, review_streak, conquered, known)
VALUES
  (1001, 1001, 'mastered', 91, 6, 12, 3, 30240, '2026-12-08T12:00:00Z', '2026-12-29T12:00:00Z', 0.2, 3, 5, true, false);

INSERT INTO study_sessions (id, user_id, deck_id, deck_name, questions, total, answered, correct, finished_at)
VALUES (1001, 1001, 1001, 'Migration fixture deck', '[]', 1, 1, 1, '2026-12-09T12:02:00Z');

INSERT INTO review_logs (user_id, word_id, session_id, mode, correct, quality)
VALUES (1001, 1001, 1001, 'spelling', true, 5),
       (1001, 1001, NULL, 'en2zh', false, 1);

INSERT INTO daily_stats (user_id, date, reviewed, correct, total, coins_earned, articles_read, reading_seconds)
VALUES (1001, '2026-12-09', 2, 2, 2, 16, 1, 225);

INSERT INTO buildings (user_id, type, level, slot)
VALUES (1001, 'cabin', 2, 1), (1002, 'cabin', 1, 1);
INSERT INTO inventory (user_id, item_key, qty)
VALUES (1001, 'energy_tea', 2), (1001, 'bld:windmill:L2', 1), (1001, 'retired-fixture-item', 3);
INSERT INTO task_claims (user_id, date, task_key) VALUES (1001, '2026-12-09', 'theme:aurora');
INSERT INTO purchases (user_id, item_key, name, kind, price)
VALUES (1001, 'energy_tea', 'Fixture tea', 'consumable', 20);

INSERT INTO explorations (id, user_id, region_key, total_events, resolved_events, answered, correct, coins_earned)
VALUES (1001, 1001, 'beach', 6, 1, 1, 1, 9);
INSERT INTO explorations (id, user_id, region_key, total_events, hearts, max_hearts)
VALUES (1002, 1002, 'beach', 6, 4, 4);
INSERT INTO explorations (id, user_id, region_key, status, total_events, resolved_events, answered, correct, coins_earned, bonus_coins, finished_at)
VALUES (1003, 1001, 'forest', 'finished', 6, 6, 6, 5, 40, 25, '2026-12-09 12:00:00+00');
INSERT INTO island_raids (id, user_id, day, waves, waves_total, waves_resolved, coins_earned)
VALUES (1001, 1001, '2026-12-09', '[]', 6, 2, 15);

INSERT INTO books (id, user_id, title, source, total_chapters, word_count)
VALUES (1001, 1001, 'Private migration fixture', 'txt', 1, 2);
INSERT INTO chapters (book_id, chapter_index, title, paragraphs, word_count)
VALUES (1001, 0, 'Chapter', '["One word"]', 2);
INSERT INTO book_progress (user_id, book_id, chapter_index, paragraph_index, read_seconds)
VALUES (1001, 1001, 0, 0, 45);
INSERT INTO book_highlights (user_id, book_id, chapter_index, paragraph_index, start_offset, end_offset, text, color)
VALUES (1001, 1001, 0, 0, 0, 3, 'One', 'sun');
INSERT INTO book_notes (user_id, book_id, chapter_index, paragraph_index, start_offset, end_offset, quote)
VALUES (1001, 1001, 0, 0, 0, 3, 'One');

COMMIT;
