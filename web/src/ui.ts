/** 跨组件的画布操作与右键菜单状态 */

export type MenuItem =
  | {
      label: string;
      onClick: () => void;
      danger?: boolean;
      hint?: string;
      /** 当前选中的一项（当前白板、当前模型…） */
      active?: boolean;
      /** 缩进到上面的分组标题之下 */
      indent?: boolean;
      /** 悬停时右侧出现「⋯」，点开换成这些针对该项的操作（重命名、删除…） */
      more?: () => MenuItem[];
    }
  | { sep: true }
  /** group：分组标题（下面跟着缩进的项），比普通小标题醒目 */
  | { title: string; group?: boolean; muted?: boolean };

export interface MenuState {
  x: number;
  y: number;
  items: MenuItem[];
  /** 替换菜单内容的自定义表单（例如编辑关系文字） */
  form?: React.ReactNode;
}

type Fn = () => void;
const menuListeners = new Set<Fn>();
const editListeners = new Set<(id: string) => void>();
let menu: MenuState | null = null;
const detailListeners = new Set<Fn>();
let detailId: string | null = null;
/** 详情弹窗里展开修改记录；切换节点时保持 */
let detailHistory = false;

export const ui = {
  /** 定位并选中节点（由画布注册） */
  focusNode: (_id: string) => {},
  /** 聚焦输入框（由输入框注册） */
  focusComposer: (_placeholder?: string) => {},

  /** 让 AI 处理某个节点：选中它并把光标放到输入框 */
  askAI(id: string, title: string) {
    ui.focusNode(id);
    ui.focusComposer(`想让 AI 怎么处理「${title}」？`);
  },

  requestEdit(id: string) {
    for (const fn of editListeners) fn(id);
  },
  onEditRequest(fn: (id: string) => void) {
    editListeners.add(fn);
    return () => {
      editListeners.delete(fn);
    };
  },

  openMenu(state: MenuState) {
    menu = state;
    for (const fn of menuListeners) fn();
  },
  closeMenu() {
    if (!menu) return;
    menu = null;
    for (const fn of menuListeners) fn();
  },
  subscribeMenu(fn: Fn) {
    menuListeners.add(fn);
    return () => {
      menuListeners.delete(fn);
    };
  },
  getMenu: () => menu,

  /** 卡片详情弹窗：传 null 关闭；history 为 true 时直接展开修改记录 */
  openDetail(id: string | null, history?: boolean) {
    const nextHistory = id === null ? false : (history ?? detailHistory);
    if (detailId === id && detailHistory === nextHistory) return;
    detailId = id;
    detailHistory = nextHistory;
    for (const fn of detailListeners) fn();
  },
  setDetailHistory(on: boolean) {
    detailHistory = on;
    for (const fn of detailListeners) fn();
  },
  getDetailHistory: () => detailHistory,
  subscribeDetail(fn: Fn) {
    detailListeners.add(fn);
    return () => {
      detailListeners.delete(fn);
    };
  },
  getDetail: () => detailId,
};
