/** Serializes naming calls so queued protected-name confirmations cannot interleave. */
export class NamingQueue {
	private tail: Promise<void> = Promise.resolve();

	run<T>(task: () => Promise<T>): Promise<T> {
		const next = this.tail.then(task);
		this.tail = this.drain(next);
		return next;
	}

	private async drain(call: Promise<unknown>): Promise<void> {
		try {
			await call;
		} catch {
			// A failed naming call must not break the queue for the next caller.
		}
	}
}
