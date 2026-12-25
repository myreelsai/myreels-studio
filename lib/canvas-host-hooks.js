/**
 * Host hooks passed into the independent canvas module.
 * Kept outside lib/canvas so the canvas module never imports host infrastructure directly.
 */
export function createCanvasHostHooks({ readRunState, authStatus, localRunVisible, toolExecutionStorage, pluginTaskTitle }) {
  return {
    assertRunVisible(runId) {
      const id = String(runId || '').trim();
      if (!id) return false;
      const state = readRunState(id);
      return Boolean(state) && localRunVisible(state, authStatus());
    },
    withAgentContext(exec, fn) {
      return toolExecutionStorage.run({ agent: exec?.agent }, fn);
    },
    formatTaskTitle: typeof pluginTaskTitle === 'function' ? pluginTaskTitle : (title) => String(title ?? ''),
  };
}
