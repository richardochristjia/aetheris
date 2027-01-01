/** Never two reads at once: a call that comes during one asks for one more. `read` must not throw. */
export async function serialRead(
  state: { busy: boolean; again: boolean },
  read: () => Promise<void>,
) {
  state.again = true;
  if (state.busy) return;
  state.busy = true;
  while (state.again) {
    state.again = false;
    await read();
  }
  state.busy = false;
}
