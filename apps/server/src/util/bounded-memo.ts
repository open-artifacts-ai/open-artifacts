/** Pure results keyed by their complete inputs (e.g. a key derivation or
 * public host-specific help). Bound retention as workspaces come and go. */
export class BoundedMemo<V> extends Map<string, V> {
  override set(key: string, value: V): this {
    if (this.size >= 256 && !this.has(key)) {
      const oldest = this.keys().next();
      if (!oldest.done) this.delete(oldest.value);
    }
    return super.set(key, value);
  }
}
