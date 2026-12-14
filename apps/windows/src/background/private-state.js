import { copyLiveState, createLiveState } from '../shared/live-model.js';

export const privateStateKey = 'privateTreeState';

// --D-- PW2 / PW3 / LT10: spanning workers share this in-memory browser-session record.
// Store the tree and its native bindings together so a woken worker sees a consistent pair.
export async function openPrivateState(storage) {
  const saved = (await storage.get(privateStateKey))[privateStateKey];
  let state = saved ? copyLiveState(saved.state) : createLiveState();
  return {
    bindings: saved?.bindings,
    snapshot: () => structuredClone(state),
    update(change) {
      const draft = structuredClone(state);
      change(draft);
      state = draft.windows.length ? copyLiveState(draft, state) : createLiveState();
      return Promise.resolve();
    },
    save(bindings) {
      return state.windows.length
        ? storage.set({ [privateStateKey]: { state, bindings } })
        : storage.remove(privateStateKey);
    },
  };
}
