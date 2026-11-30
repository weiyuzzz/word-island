-- 存量库夹具：旧版 ensureSeeded()（main@f29f60c，src/server/player.ts）在全新
-- 空库上建出的结构，原样摘录，未做任何修改；随后是同一函数里的 alter 补列 /
-- 约束替换块（逐句转写为 SQL），最后是几行模拟多账号改造前遗留的单人数据
-- （user_id 全部为 NULL，users 表为空——真实存量库在首次注册前就是这个状态）。
-- 仅供 src/server/__tests__/legacy-adopt.test.ts 使用：先建旧库，再跑 drizzle
-- 迁移，验证数据不丢失且结构收敛到 schema。不要在生产库上执行本文件。
create table if not exists users (
        id serial primary key,
        username text not null unique,
        password_hash text not null,
        role text not null default 'user',
        created_at timestamptz not null default now()
      );
      create table if not exists sessions (
        token text primary key,
        user_id integer not null references users(id) on delete cascade,
        expires_at timestamptz not null,
        created_at timestamptz not null default now()
      );
      create table if not exists players (
        id serial primary key,
        user_id integer,
        name text not null default '岛主',
        coins integer not null default 120,
        xp integer not null default 0,
        streak integer not null default 0,
        best_streak integer not null default 0,
        last_study_date text,
        daily_goal integer not null default 30,
        last_login_reward_date text,
        total_answered integer not null default 0,
        total_correct integer not null default 0,
        created_at timestamptz not null default now()
      );
      create table if not exists decks (
        id serial primary key,
        user_id integer,
        slug text,
        name text not null,
        description text not null default '',
        kind text not null default 'custom',
        color text not null default 'ocean',
        created_at timestamptz not null default now()
      );
      create table if not exists words (
        id serial primary key,
        user_id integer,
        deck_id integer not null references decks(id) on delete cascade,
        word text not null,
        word_key text not null,
        phonetic text not null default '',
        pos text not null default '',
        meaning text not null,
        example text not null default '',
        translation text not null default '',
        difficulty integer not null default 2,
        created_at timestamptz not null default now()
      );
      create unique index if not exists words_deck_word_key_idx on words(deck_id, word_key);
      create table if not exists word_progress (
        id serial primary key,
        user_id integer,
        word_id integer not null unique references words(id) on delete cascade,
        status text not null default 'new',
        proficiency integer not null default 0,
        streak integer not null default 0,
        correct_count integer not null default 0,
        wrong_count integer not null default 0,
        lapses integer not null default 0,
        interval_minutes integer not null default 0,
        last_reviewed_at timestamptz,
        next_review_at timestamptz,
        first_learned_at timestamptz,
        mastered_at timestamptz
      );
      create index if not exists word_progress_next_review_idx on word_progress(next_review_at);
      create table if not exists review_logs (
        id serial primary key,
        user_id integer,
        word_id integer not null references words(id) on delete cascade,
        session_id integer,
        mode text not null,
        correct boolean not null,
        quality integer not null,
        response_ms integer not null default 0,
        created_at timestamptz not null default now()
      );
      create index if not exists review_logs_created_idx on review_logs(created_at);
      create table if not exists study_sessions (
        id serial primary key,
        user_id integer,
        deck_id integer,
        deck_name text not null default '全部词库',
        kind text not null default 'mixed',
        questions jsonb not null,
        total integer not null,
        answered integer not null default 0,
        correct integer not null default 0,
        current_streak integer not null default 0,
        best_streak integer not null default 0,
        coins_earned integer not null default 0,
        xp_earned integer not null default 0,
        bonus_coins integer not null default 0,
        bonus_xp integer not null default 0,
        started_at timestamptz not null default now(),
        finished_at timestamptz
      );
      create table if not exists daily_stats (
        id serial primary key,
        user_id integer,
        date text not null,
        new_learned integer not null default 0,
        reviewed integer not null default 0,
        correct integer not null default 0,
        total integer not null default 0,
        coins_earned integer not null default 0,
        xp_earned integer not null default 0,
        sessions_completed integer not null default 0,
        best_streak integer not null default 0
      );
      create table if not exists buildings (
        id serial primary key,
        user_id integer,
        type text not null,
        level integer not null default 1,
        slot integer not null,
        built_at timestamptz not null default now(),
        upgraded_at timestamptz
      );
      create table if not exists task_claims (
        id serial primary key,
        user_id integer,
        date text not null,
        task_key text not null,
        claimed_at timestamptz not null default now()
      );
      create table if not exists achievements (
        id serial primary key,
        user_id integer,
        key text not null,
        unlocked_at timestamptz not null default now()
      );
      create table if not exists explorations (
        id serial primary key,
        user_id integer,
        region_key text not null,
        status text not null default 'active',
        total_events integer not null default 0,
        resolved_events integer not null default 0,
        hearts integer not null default 3,
        max_hearts integer not null default 3,
        answered integer not null default 0,
        correct integer not null default 0,
        current_streak integer not null default 0,
        best_streak integer not null default 0,
        coins_earned integer not null default 0,
        xp_earned integer not null default 0,
        monsters_defeated integer not null default 0,
        chests_found integer not null default 0,
        bonus_coins integer not null default 0,
        bonus_xp integer not null default 0,
        items_found jsonb not null default '[]'::jsonb,
        report jsonb not null default '[]'::jsonb,
        started_at timestamptz not null default now(),
        finished_at timestamptz
      );
      create table if not exists exploration_events (
        id serial primary key,
        exploration_id integer not null references explorations(id) on delete cascade,
        event_key text not null,
        kind text not null,
        position integer not null,
        status text not null default 'pending',
        payload jsonb not null,
        coins_earned integer not null default 0,
        xp_earned integer not null default 0,
        resolved_at timestamptz
      );
      create index if not exists exploration_events_run_idx on exploration_events(exploration_id);
      create table if not exists player_quests (
        id serial primary key,
        user_id integer,
        quest_key text not null,
        npc_key text not null,
        progress integer not null default 0,
        target integer not null default 1,
        claimed_at timestamptz,
        updated_at timestamptz not null default now()
      );
      create table if not exists inventory (
        id serial primary key,
        user_id integer,
        item_key text not null,
        qty integer not null default 1,
        created_at timestamptz not null default now()
      );
      create table if not exists purchases (
        id serial primary key,
        user_id integer,
        item_key text not null,
        name text not null,
        kind text not null,
        price integer not null,
        created_at timestamptz not null default now()
      );
      create table if not exists region_progress (
        id serial primary key,
        user_id integer,
        region_key text not null,
        runs integer not null default 0,
        events_resolved integer not null default 0,
        monsters_defeated integer not null default 0,
        chests_found integer not null default 0,
        last_run_at timestamptz
      );
      create table if not exists word_audio (
        word_key text not null,
        accent text not null default 'us',
        audio bytea not null,
        content_type text not null default 'audio/mpeg',
        created_at timestamptz not null default now(),
        primary key (word_key, accent)
      );;

-- ---- 以下为旧版 ensureSeeded() 的 alter 块（逐句转写） ----
alter table players add column if not exists user_id integer;
alter table decks add column if not exists user_id integer;
alter table words add column if not exists user_id integer;
alter table word_progress add column if not exists user_id integer;
alter table review_logs add column if not exists user_id integer;
alter table study_sessions add column if not exists user_id integer;
alter table daily_stats add column if not exists user_id integer;
alter table buildings add column if not exists user_id integer;
alter table task_claims add column if not exists user_id integer;
alter table achievements add column if not exists user_id integer;
alter table explorations add column if not exists user_id integer;
alter table player_quests add column if not exists user_id integer;
alter table inventory add column if not exists user_id integer;
alter table purchases add column if not exists user_id integer;
alter table region_progress add column if not exists user_id integer;
alter table daily_stats add column if not exists id serial;
alter table achievements add column if not exists id serial;
alter table region_progress add column if not exists id serial;
alter table daily_stats drop constraint if exists daily_stats_pkey;
alter table buildings drop constraint if exists buildings_slot_key;
alter table buildings drop constraint if exists buildings_slot_unique;
alter table achievements drop constraint if exists achievements_pkey;
alter table region_progress drop constraint if exists region_progress_pkey;
alter table inventory drop constraint if exists inventory_item_key_key;
alter table inventory drop constraint if exists inventory_item_key_unique;
alter table decks drop constraint if exists decks_slug_key;
alter table decks drop constraint if exists decks_slug_unique;
drop index if exists task_claims_date_key_idx;
drop index if exists player_quests_key_idx;
create unique index if not exists daily_stats_user_date_idx on daily_stats(user_id, date);
create unique index if not exists buildings_user_slot_idx on buildings(user_id, slot);
create unique index if not exists achievements_user_key_idx on achievements(user_id, key);
create unique index if not exists task_claims_user_date_key_idx on task_claims(user_id, date, task_key);
create unique index if not exists player_quests_user_key_idx on player_quests(user_id, quest_key);
create unique index if not exists inventory_user_item_idx on inventory(user_id, item_key);
create unique index if not exists region_progress_user_region_idx on region_progress(user_id, region_key);
create unique index if not exists decks_user_slug_idx on decks(user_id, slug);

-- ---- 模拟遗留单人数据：users 为空，全部 user_id 为 NULL ----
insert into players (user_id, name, coins, xp, streak, best_streak, total_answered, total_correct)
values (null, '岛主', 500, 100, 3, 5, 42, 30);
insert into decks (user_id, slug, name, kind) values (null, 'legacy-deck', '遗留词库', 'custom');
insert into words (user_id, deck_id, word, word_key, meaning) values
  (null, 1, 'serendipity', 'serendipity', '意外发现美好事物的运气'),
  (null, 1, 'resilient', 'resilient', '有韧性的'),
  (null, 1, 'ubiquitous', 'ubiquitous', '无处不在的');
insert into daily_stats (user_id, date, new_learned, reviewed, correct, total, coins_earned, xp_earned, sessions_completed, best_streak)
values (null, '2026-11-28', 3, 2, 4, 5, 50, 20, 1, 4);
insert into buildings (user_id, type, level, slot) values (null, 'cabin', 2, 0);
insert into task_claims (user_id, date, task_key) values (null, '2026-11-28', 'new10');
insert into word_audio (word_key, accent, audio, content_type) values ('hello', 'us', '\x00', 'audio/mpeg');
