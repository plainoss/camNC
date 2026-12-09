/**
 * Why the feature an open dialog is making isn't made yet, as a missing pick, for its row in the feature list to show
 * red while it waits. The dialog says so; the list reads it. Null when it's fine or no dialog says.
 */
let problem: string | null = null;
const listeners = new Set<() => void>();
export function setPendingProblem(next: string | null) {
  if (next === problem) return;
  problem = next;
  listeners.forEach(listener => listener());
}
export const subscribePendingProblem = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
export const pendingProblemNow = () => problem;

/**
 * Why the step an open dialog is making or changing fails as it's set, named by the dialog's title, so its row in the
 * feature list shows red with the same words the dialog's title does. Null when it's fine or no dialog is open.
 */
let failing: { title: string; message: string } | null = null;
const failingListeners = new Set<() => void>();
export function setDialogFailing(next: { title: string; message: string } | null) {
  if (next?.title === failing?.title && next?.message === failing?.message) return;
  failing = next;
  failingListeners.forEach(listener => listener());
}
export const subscribeDialogFailing = (listener: () => void) => {
  failingListeners.add(listener);
  return () => failingListeners.delete(listener);
};
export const dialogFailingNow = () => failing;
