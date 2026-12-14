// Session Management Layout ED11: after the panel reconnects to the worker (for example after the worker
// restarted), it claims its open Edit view again and waits for the answer. If another window claimed the
// Edit view in the meantime, the worker refuses and `onRefused` gets its message ("Finish editing … first.",
// ED12), so this panel closes its Edit view. A connection that drops again isn't a refusal: the next
// reconnect claims again.
export function reclaimEdit(ask, claim, onRefused) {
  if (!claim) return Promise.resolve(true);
  return ask({ type: 'begin-edit', ...claim }).then(() => true, (error) => {
    if (error?.disconnected) return null;
    onRefused(error.message);
    return false;
  });
}
