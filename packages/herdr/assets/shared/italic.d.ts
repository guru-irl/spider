export interface ItalicView {
  selectable(value: boolean): this;
  scrollable(value: boolean): this;
  min_w(value: number): this;
  whitespace_nowrap(): this;
  overflow_hidden(): this;
  text_color(color: string): this;
}
export function italicName<T extends ItalicView>(textView: { html(id: string, html: string): T }, id: string, name: string, color?: string): T;
