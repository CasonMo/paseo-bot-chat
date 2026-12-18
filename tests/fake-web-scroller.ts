/** A measured web scroll container for ChatStream tests (real client/web DOM helpers read it). */
export const STREAM_ROW_PREFIX = "pbc-stream-row:";

export class FakeWebScroller {
  scrollTop = 0;
  viewport = 500;
  contentTop = 16;
  contentBottom = 16;
  extraTop = 0;
  extraBottom = 0;
  defaultHeight = 40;
  rowOrder: string[] = [];
  heights = new Map<string, number>();
  scrollLog: number[] = [];

  constructor(readonly prefix = STREAM_ROW_PREFIX) {}

  setRows(keys: string[]): void {
    this.rowOrder = keys;
  }

  setHeight(key: string, height: number): void {
    this.heights.set(key, height);
  }

  heightOf(key: string): number {
    return this.heights.get(key) ?? this.defaultHeight;
  }

  topOfIndex(index: number): number {
    let top = this.contentTop + this.extraTop;
    for (let i = 0; i < index; i++) top += this.heightOf(this.rowOrder[i]!);
    return top;
  }

  get contentHeight(): number {
    const rows = this.rowOrder.reduce((sum, key) => sum + this.heightOf(key), 0);
    return this.contentTop + this.extraTop + rows + this.extraBottom + this.contentBottom;
  }

  get scrollHeight(): number {
    return this.contentHeight;
  }

  get clientHeight(): number {
    return this.viewport;
  }

  get maxScroll(): number {
    return Math.max(0, this.contentHeight - this.viewport);
  }

  scroll(options: { top: number; behavior?: string }): void {
    this.scrollLog.push(options.top);
    this.scrollTop = Math.max(0, Math.min(options.top, this.maxScroll));
  }

  getBoundingClientRect() {
    return { top: 0, bottom: this.viewport, height: this.viewport, left: 0, right: 800, width: 800 };
  }

  rowTop(key: string): number {
    const index = this.rowOrder.indexOf(key);
    return index < 0 ? Number.NaN : this.topOfIndex(index);
  }

  rowOffsetInViewport(key: string): number {
    return this.rowTop(key) - this.scrollTop;
  }

  rowBottomInViewport(key: string): number {
    return this.rowOffsetInViewport(key) + this.heightOf(key);
  }

  firstVisibleKey(): string | null {
    const top = this.scrollTop;
    const bottom = top + this.viewport;
    for (let index = 0; index < this.rowOrder.length; index++) {
      const rowTop = this.topOfIndex(index);
      if (rowTop + this.heightOf(this.rowOrder[index]!) > top && rowTop < bottom) return this.rowOrder[index]!;
    }
    return null;
  }

  visibleKeys(): string[] {
    const top = this.scrollTop;
    const bottom = top + this.viewport;
    return this.rowOrder.filter((key, index) => {
      const rowTop = this.topOfIndex(index);
      return rowTop + this.heightOf(key) > top && rowTop < bottom;
    });
  }

  private rowNode(key: string) {
    const index = this.rowOrder.indexOf(key);
    return {
      getAttribute: (name: string) => (name === "data-testid" ? `${this.prefix}${key}` : null),
      getBoundingClientRect: () => {
        const top = (index < 0 ? 0 : this.topOfIndex(index)) - this.scrollTop;
        const height = this.heightOf(key);
        return { top, bottom: top + height, height, left: 0, right: 800, width: 800 };
      },
    };
  }

  querySelectorAll(selector: string) {
    const match = /^\[data-testid\^="(.*)"\]$/.exec(selector);
    if (!match) return [];
    const prefix = match[1]!;
    return this.rowOrder.filter((key) => `${this.prefix}${key}`.startsWith(prefix)).map((key) => this.rowNode(key));
  }

  /** The ref object a mocked ScrollView exposes. */
  ref() {
    return { getScrollableNode: () => this };
  }

  /** A scroll event with the measured content/viewport values. */
  scrollEvent(offset = this.scrollTop, contentHeight = this.contentHeight, viewport = this.viewport) {
    return {
      nativeEvent: {
        contentOffset: { y: offset },
        contentSize: { height: contentHeight },
        layoutMeasurement: { height: viewport },
      },
    };
  }

  scrollToKey(key: string): void {
    const index = this.rowOrder.indexOf(key);
    const top = index < 0 ? 0 : this.topOfIndex(index);
    this.scrollTop = Math.max(0, Math.min(top, this.maxScroll));
  }
}
