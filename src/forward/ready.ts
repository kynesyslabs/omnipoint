// Indexed min-heap. A key changes only through an event on that one
// owner, which repairs it in O(log n). Cancellation deletes one entry.
// Preserve the turn on re-key, rotating only after successful service.
export class Ready<T> {
  private entries: T[] = [];
  private index = new Map<T, number>();
  private turns = new Map<T, number>();
  private clock = 0;

  constructor(private key: (item: T) => number) {}

  get head() { return this.entries[0]; }
  has(item: T) { return this.index.has(item); }

  add(item: T) {
    if (!this.index.has(item)) {
      this.turns.set(item, this.clock++);
      this.put(this.entries.length, item);
    }
    this.repair(item);
  }

  remove(item: T) {
    const i = this.index.get(item);
    if (i === undefined) return;
    this.index.delete(item);
    this.turns.delete(item);
    const last = this.entries.pop()!;
    if (last !== item) {
      this.put(i, last);
      this.repair(last);
    }
  }

  rotate(item: T) {
    if (!this.index.has(item)) return;
    this.turns.set(item, this.clock++);
    this.repair(item);
  }

  private before(a: T, b: T) {
    return (this.key(a) - this.key(b) || this.turns.get(a)! - this.turns.get(b)!) < 0;
  }

  private put(i: number, item: T) {
    this.entries[i] = item;
    this.index.set(item, i);
  }

  private repair(item: T) {
    let i = this.index.get(item)!;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (!this.before(item, this.entries[parent]!)) break;
      this.put(i, this.entries[parent]!);
      i = parent;
    }
    while (2 * i + 1 < this.entries.length) {
      let child = 2 * i + 1;
      const right = this.entries[child + 1];
      if (right && this.before(right, this.entries[child]!)) child++;
      if (!this.before(this.entries[child]!, item)) break;
      this.put(i, this.entries[child]!);
      i = child;
    }
    this.put(i, item);
  }
}
