export default {
  machines: [{ id: "m-studio", name: "Mac Studio" }, { id: "m-mini", name: "macmini" }],
  records: [
    { kind: "demo/source@1", id: "cpu", spec: { name: "处理器占用", on: true } },
    { kind: "demo/source@1", id: "disk", spec: { name: "磁盘读写（很长的名字，用来看窄屏怎么换行）", on: false } },
    { kind: "demo/source@1", id: "net", owner: "m-mini", spec: { name: "网络流量", on: true } },
  ],
  operations: {
    "demo/source@1": {
      toggle: (record, input, fake) => fake.write(record, { on: !record.spec.on }),
    },
  },
};
