// 组件模板的清单（不含代码）：整个页面只取一次，卡片按 ref 查展开时的宽度
import { useSyncExternalStore } from "react";
import type { WidgetTemplateInfo } from "../../server/types.ts";

let byRef = new Map<string, WidgetTemplateInfo>();
let loading: Promise<void> | undefined;
const listeners = new Set<() => void>();

function load() {
  loading ??= fetch("/api/widgets")
    .then((r) => r.json())
    .then((list: WidgetTemplateInfo[]) => {
      byRef = new Map(list.map((t) => [t.ref, t]));
      for (const fn of listeners) fn();
    })
    .catch(() => {
      // 取不到就用默认宽度，下次再试
      loading = undefined;
    });
}

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  load();
  return () => listeners.delete(fn);
};

export function useTemplateWidth(ref: string | undefined) {
  return useSyncExternalStore(subscribe, () => (ref ? byRef.get(ref)?.width : undefined));
}
