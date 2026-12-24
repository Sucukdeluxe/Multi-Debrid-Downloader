export class FileSaveGenerations {
  private shared = 0;
  private readonly byFile = new Map<string, number>();

  public current(file: string): number {
    return this.shared + (this.byFile.get(file) ?? 0);
  }

  public supersede(file: string): void {
    this.byFile.set(file, (this.byFile.get(file) ?? 0) + 1);
  }

  public supersedeAll(): void {
    this.shared += 1;
  }
}

export class FileSaveQueue<T> {
  private readonly saves = new Map<string, T>();

  public get waiting(): boolean {
    return this.saves.size > 0;
  }

  public get(file: string): T | undefined {
    return this.saves.get(file);
  }

  public put(file: string, save: T): void {
    this.saves.set(file, save);
  }

  public take(file: string): T | undefined {
    const save = this.saves.get(file);
    this.saves.delete(file);
    return save;
  }

  public takeNext(): T | undefined {
    const next = this.saves.keys().next();
    return next.done ? undefined : this.take(next.value);
  }

  public takeAll(): T[] {
    const all = [...this.saves.values()];
    this.saves.clear();
    return all;
  }
}
