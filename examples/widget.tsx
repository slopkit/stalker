/** @jsxRuntime classic @jsx h */
// A .tsx file. `h` stands in for React, so the example needs no dependency.
type Props = { label: string; items: string[] };

const h = (tag: string | ((p: any) => string), props: any, ...children: unknown[]): string =>
  typeof tag === "function" ? tag(props) : `<${tag}>${children.flat().join("")}</${tag}>`;

function Item({ text }: { text: string }) {
  return <li>don't "count" {text.length > 0 ? <b>{text}</b> : null} here</li>;
}

export const Widget = ({ label, items }: Props) => (
  <ul title={label}>
    {items.map((text) => (
      <Item {...{ text }} key={text} />
    ))}
  </ul>
);

export function neverRendered() {
  return <p>never</p>;
}
