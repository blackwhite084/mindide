// 方向白板上次整理的结果看过没有：只在本地记，按空间
import type { SpaceMeta } from "../../server/types.ts";

const key = (space: string) => `organize-seen:${space}`;

function seenAt(space: string) {
  try {
    return Number(localStorage.getItem(key(space)) ?? 0);
  } catch {
    return 0;
  }
}

/** 上次整理的结果还没看过 */
export const organizeUnseen = (space: SpaceMeta | undefined) =>
  !!space?.organizedAt && !!space.organizedNote && seenAt(space.id) < space.organizedAt;

export function markOrganizeSeen(space: SpaceMeta) {
  try {
    localStorage.setItem(key(space.id), String(space.organizedAt ?? Date.now()));
  } catch {}
}
