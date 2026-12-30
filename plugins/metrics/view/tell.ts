// 把用户在这一页做成的事告诉旁边会话的 Agent。自己经桥调、不从页面库导入：旧版 App 的页面库里没有，导入了整页打不开。
type Bridge = {
  context?: { session?: string | null };
  call(record: { kind: string; id: string }, operation: "tell", input: { text: string; key?: string }): Promise<unknown>;
};
const coda = () => (window as unknown as { coda: Bridge }).coda;

/** 这一页旁边的会话，在用户动手的那一刻取。 */
export const beside = () => coda().context?.session;

/** 旁边没有会话就不说；旧版 Coda 没有这个操作，说不成就算了。 */
export function tell(session: string | null | undefined, text: string, key?: string) {
  if (session) coda().call({ kind: "coda/thread@1", id: session }, "tell", { text, ...(key && { key }) }).catch(() => {});
}
