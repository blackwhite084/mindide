import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { ui } from "./ui.ts";

export function ContextMenu() {
  const menu = useSyncExternalStore(ui.subscribeMenu, ui.getMenu);
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x: 0, y: 0 });

  // 贴边时向内收，避免菜单超出窗口；表单内容变多（异步加载、切换步骤）时重新计算
  useLayoutEffect(() => {
    if (!menu || !ref.current) return;
    const el = ref.current;
    const fit = () => {
      const r = el.getBoundingClientRect();
      setPos({
        x: Math.max(8, Math.min(menu.x, window.innerWidth - r.width - 8)),
        y: Math.max(8, Math.min(menu.y, window.innerHeight - r.height - 8)),
      });
    };
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [menu]);

  useEffect(() => {
    if (!menu) return;
    const close = (e: Event) => {
      if (e instanceof KeyboardEvent && e.key !== "Escape") return;
      // 菜单内的点击和滚动（白板多时菜单要滚动才能看到旧白板和底部操作）不关闭
      if ((e.type === "pointerdown" || e.type === "wheel") && ref.current?.contains(e.target as Node)) return;
      ui.closeMenu();
    };
    window.addEventListener("pointerdown", close, true);
    window.addEventListener("keydown", close, true);
    window.addEventListener("wheel", close, true);
    return () => {
      window.removeEventListener("pointerdown", close, true);
      window.removeEventListener("keydown", close, true);
      window.removeEventListener("wheel", close, true);
    };
  }, [menu]);

  if (!menu) return null;
  return (
    <div
      ref={ref}
      className="ctx-menu"
      style={{ left: pos.x || menu.x, top: pos.y || menu.y }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {menu.form ??
        menu.items.map((item, i) => {
          if ("sep" in item) return <div key={i} className="ctx-sep" />;
          if ("title" in item)
            return (
              <div key={i} className={`ctx-title ${item.group ? "group" : ""} ${item.muted ? "muted-group" : ""}`} title={item.title}>
                {item.title}
              </div>
            );
          return (
            <button
              key={i}
              className={`ctx-item ${item.danger ? "danger" : ""} ${item.active ? "active" : ""} ${item.indent ? "indent" : ""}`}
              onClick={() => {
                ui.closeMenu();
                item.onClick();
              }}
            >
              <span className="ctx-label" title={item.label}>
                {item.label}
              </span>
              {item.hint && <span className="ctx-hint">{item.hint}</span>}
              {item.more && (
                <span
                  className="ctx-more"
                  title="更多操作"
                  onClick={(e) => {
                    e.stopPropagation();
                    ui.openMenu({ ...menu, items: item.more!() });
                  }}
                >
                  ⋯
                </span>
              )}
            </button>
          );
        })}
    </div>
  );
}
