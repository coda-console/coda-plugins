// GET /view 的消息：[u8 类型][u32be 长度][正文]。画面的正文是 [u32be 帧号][u8 是否清晰图][JPEG]。
export const HEARTBEAT = 0, EVENT = 1, FRAME = 2;

export function message(type, ...parts) {
  const head = Buffer.alloc(5);
  head[0] = type;
  head.writeUInt32BE(parts.reduce((sum, part) => sum + part.length, 0), 1);
  return Buffer.concat([head, ...parts]);
}
export const heartbeat = () => message(HEARTBEAT);
export const event = value => message(EVENT, Buffer.from(JSON.stringify(value)));
export function frame(number, still, jpeg) {
  const head = Buffer.alloc(5);
  head.writeUInt32BE(number);
  head[4] = still ? 1 : 0;
  return message(FRAME, head, jpeg);
}

// 收的一侧：喂进任意切开的字节，回答读完整了的消息。
export function decoder() {
  let rest = Buffer.alloc(0);
  return chunk => {
    rest = Buffer.concat([rest, chunk]);
    const messages = [];
    while (rest.length >= 5 && rest.length >= 5 + rest.readUInt32BE(1)) {
      const type = rest[0], body = rest.subarray(5, 5 + rest.readUInt32BE(1));
      rest = rest.subarray(5 + body.length);
      messages.push(type === EVENT ? { type, event: JSON.parse(body.toString()) }
        : type === FRAME ? { type, number: body.readUInt32BE(0), still: body[4] === 1, jpeg: body.subarray(5) } : { type });
    }
    return messages;
  };
}
