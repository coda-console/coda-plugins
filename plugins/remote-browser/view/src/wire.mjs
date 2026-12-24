// GET /view 的消息，收的一侧（受控端那侧是 lib/wire.mjs）：喂进任意切开的字节，回答读完整了的消息。
export const EVENT = 1, FRAME = 2;

export function decoder() {
  let chunks = [], have = 0;
  const text = new TextDecoder();
  // 攒着的前 `size` 个字节合成一段。
  const joined = size => {
    if (chunks[0].length < size) {
      const all = new Uint8Array(have);
      let at = 0;
      for (const chunk of chunks) { all.set(chunk, at); at += chunk.length; }
      chunks = [all];
    }
    return chunks[0];
  };
  const number = (bytes, at) => new DataView(bytes.buffer, bytes.byteOffset + at, 4).getUint32(0);
  return chunk => {
    chunks.push(chunk);
    have += chunk.length;
    const messages = [];
    while (have >= 5) {
      const size = 5 + number(joined(5), 1);
      if (have < size) break;
      const bytes = joined(size), type = bytes[0], body = bytes.subarray(5, size);
      chunks[0] = bytes.subarray(size);
      have -= size;
      messages.push(type === EVENT ? { type, event: JSON.parse(text.decode(body)) }
        : type === FRAME ? { type, number: number(body, 0), still: body[4] === 1, first: number(body, 5), input: number(body, 9), browser: body[13] << 8 | body[14], quality: body[15], scale: body[16] / 100, jpeg: body.slice(17) } : { type });
    }
    return messages;
  };
}
