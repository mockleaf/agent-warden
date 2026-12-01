/** 按用户操作顺序完成写入；一次失败不阻塞后续操作，调用方仍能收到失败。 */
export class PolicyUpdateQueue {
  private tail: Promise<unknown> = Promise.resolve();

  public enqueue<T>(write: () => Promise<T>): Promise<T> {
    const result = this.tail.then(write);
    this.tail = result.catch(() => undefined);
    return result;
  }
}
