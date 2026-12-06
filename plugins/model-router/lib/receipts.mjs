// direct 固定直连的结构化回执：内存环形缓冲，只含非密信息（无请求内容、无 Key），重启即清。
export const LIMIT = 200;
const key = (recordId, requestId) => `${recordId}\0${requestId}`;

export class Receipts {
  constructor(limit = LIMIT) {
    this.limit = limit;
    this.list = [];             // 按落定先后，最新在末尾
    this.byRequest = new Map(); // recordId + requestId → 回执（同一条 Source 内同 id 取最新；不同 Source 各管各的）
  }

  add(receipt) {
    this.list.push(receipt);
    this.byRequest.set(key(receipt.recordId, receipt.requestId), receipt);
    while (this.list.length > this.limit) {
      const old = this.list.shift();
      if (this.byRequest.get(key(old.recordId, old.requestId)) === old) this.byRequest.delete(key(old.recordId, old.requestId));
    }
  }

  // 只认属于这条记录的回执：别的 Source 的 requestId 一律是 null。
  get(recordId, requestId) {
    const found = this.byRequest.get(key(recordId, requestId));
    return found ? structuredClone(found) : null;
  }

  recent(recordId, limit) {
    return this.list.filter(receipt => receipt.recordId === recordId).reverse().slice(0, limit).map(receipt => structuredClone(receipt));
  }
}
