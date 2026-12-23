import { useState } from "react";
import { call, definePage, records, type Item } from "coda/view";
import { Row, type Source } from "./rows";

const read = { sources: records<Source>("demo/source@1") };

export default definePage({
  title: "来源列表",
  read,
  Page({ data: { sources } }) {
    const [失败, set失败] = useState("");
    const toggle = (source: Item<Source>) => call(source, "toggle").then(() => set失败(""), (error) => set失败(`${error.code}：${error.message}`));
    return (
      <section className="sources">
        <h1>来源列表</h1>
        <ul>{sources.map((source) => <Row key={source.id} source={source} onToggle={() => toggle(source)} />)}</ul>
        {失败 && <p className="warn">{失败}</p>}
      </section>
    );
  },
});
