-- Run after Drizzle migration, with all application writers stopped.
-- Credits only unpaid legacy rewards. Historical game and learning rows are retained.
\set ON_ERROR_STOP on
BEGIN;

LOCK TABLE players, explorations, island_raids, inventory, legacy_game_settlements IN SHARE ROW EXCLUSIVE MODE;

DO $$
DECLARE
  settlement record;
  affected integer;
BEGIN
  IF EXISTS (
    SELECT 1 FROM explorations WHERE status = 'active' AND finished_at IS NULL AND user_id IS NULL
    UNION ALL
    SELECT 1 FROM island_raids WHERE status = 'active' AND finished_at IS NULL AND user_id IS NULL
  ) THEN
    RAISE EXCEPTION 'Adopt unowned legacy single-player data before archive settlement';
  END IF;

  FOR settlement IN
    SELECT 'exploration' AS source, id AS legacy_id, user_id,
      CASE WHEN answered = 0 THEN 0 WHEN total_events > 0 AND resolved_events >= total_events THEN 25 ELSE 8 END AS coins,
      (answered = 0 AND max_hearts = 4) AS refunded_tea
    FROM explorations
    WHERE status = 'active' AND finished_at IS NULL AND user_id IS NOT NULL
    UNION ALL
    SELECT 'raid' AS source, id AS legacy_id, user_id, coins_earned, false
    FROM island_raids
    WHERE status = 'active' AND finished_at IS NULL AND user_id IS NOT NULL
    ORDER BY user_id, source, legacy_id
  LOOP
    IF settlement.coins < 0 THEN
      RAISE EXCEPTION 'Invalid pending legacy reward for % %', settlement.source, settlement.legacy_id;
    END IF;
    INSERT INTO legacy_game_settlements (source, legacy_id, user_id, coins, refunded_tea)
    VALUES (settlement.source, settlement.legacy_id, settlement.user_id, settlement.coins, settlement.refunded_tea)
    ON CONFLICT (source, legacy_id) DO NOTHING;
    IF FOUND THEN
      UPDATE players SET coins = coins + settlement.coins WHERE user_id = settlement.user_id;
      GET DIAGNOSTICS affected = ROW_COUNT;
      IF affected <> 1 THEN
        RAISE EXCEPTION 'Expected one player for legacy settlement %, found %', settlement.user_id, affected;
      END IF;
      IF settlement.refunded_tea THEN
        INSERT INTO inventory (user_id, item_key, qty) VALUES (settlement.user_id, 'energy_tea', 1)
        ON CONFLICT (user_id, item_key) DO UPDATE SET qty = inventory.qty + 1;
      END IF;
    END IF;
  END LOOP;
END $$;

COMMIT;
