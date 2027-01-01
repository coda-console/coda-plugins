// 插件各模块共用的错误写法：带错误码，且都没有写入（effects: none）。
export const failure = (code, message) => Object.assign(new Error(message), { code, effects: 'none' });
export const invalidInput = message => failure('invalid_input', message);
export const unsupported = message => failure('unsupported', message);
