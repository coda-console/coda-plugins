// GET /view 的消息：[u8 类型][u32be 长度][正文]。画面的正文是 [u32be 帧号][u8 标记][u32be 头一批输入][u32be 最后一批输入][u16be 出图毫秒][u8 质量][u8 大小][JPEG]。
export const HEARTBEAT = 0, EVENT = 1, FRAME = 2;
// 画面的标记，可以相加：清晰图；接着上一段；后面还有，收齐了才画。
const STILL = 1, REST = 2, MORE = 4;

export function message(type, ...parts) {
  const head = Buffer.alloc(5);
  head[0] = type;
  head.writeUInt32BE(parts.reduce((sum, part) => sum + part.length, 0), 1);
  return Buffer.concat([head, ...parts]);
}
export const heartbeat = () => message(HEARTBEAT);
export const event = value => message(EVENT, Buffer.from(JSON.stringify(value)));
// 这一帧头一次带上第 `first` 到 `input` 批输入的效果，没有都是 0；`browser`：从开始做到 Chrome 出这一帧多久，几批的取平均。`scale` 是网页大小的几倍，全尺寸写成 0。
export function frame({ number, still, rest, more, first, input, browser, quality, scale, jpeg }) {
  const head = Buffer.alloc(17);
  head.writeUInt32BE(number);
  head[4] = (still ? STILL : 0) | (rest ? REST : 0) | (more ? MORE : 0);
  head.writeUInt32BE(first, 5);
  head.writeUInt32BE(input, 9);
  head.writeUInt16BE(Math.min(browser, 65535), 13);
  head[15] = quality;
  head[16] = scale === 'full' ? 0 : scale * 100;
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
        : type === FRAME ? { type, number: body.readUInt32BE(0), still: !!(body[4] & STILL), rest: !!(body[4] & REST), more: !!(body[4] & MORE), first: body.readUInt32BE(5), input: body.readUInt32BE(9), jpeg: body.subarray(17) } : { type });
    }
    return messages;
  };
}
