/**
 * 移动端硬件返回键（Android）与对话框关闭的统一栈。
 * 弹窗挂载时登记关闭动作，卸载时注销；按下返回键先关闭最上层弹窗，
 * 没有弹窗时由 App.vue 决定回退移动端页面还是交给系统退出。
 */
type DismissEntry = {
  id: number;
  close: () => void;
};

const stack: DismissEntry[] = [];
let nextId = 0;

export function registerBackDismiss(close: () => void): () => void {
  const id = ++nextId;
  stack.push({ id, close });
  return () => {
    const index = stack.findIndex((entry) => entry.id === id);
    if (index >= 0) stack.splice(index, 1);
  };
}

/** 关闭最上层登记的弹窗；没有可关闭的弹窗时返回 false。 */
export function dismissTopBack(): boolean {
  const top = stack[stack.length - 1];
  if (!top) return false;
  stack.pop();
  try {
    top.close();
  } catch {
    /* 关闭失败时不影响后续返回键处理 */
  }
  return true;
}
