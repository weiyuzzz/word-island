/**
 * Kept disabled on the live application until the economy cutover has settled
 * earned rewards from in-progress legacy games.
 */
export function legacyGameArchived(): boolean {
  return process.env.WORD_ISLAND_GAME_ARCHIVE === "true";
}

export function assertLegacyGameWritable(): void {
  if (legacyGameArchived()) {
    throw new Error("旧版玩法已归档，历史记录仍可查看");
  }
}
