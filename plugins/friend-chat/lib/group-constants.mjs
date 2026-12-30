// 群同步各模块共用的常量。
export const GROUP_SYNC = 'friend-chat/group-sync@1';
// 本机那条同步记录的 key，也是名片的记录 ID。
export const SYNC_KEY = 'local';
// 一次请求、一帧至多 MAX_EVENTS 条事件，分页 PAGE 条；断线、发不出名片按 RETRY_FIRST 起翻倍、封顶 RETRY_MAX 退避。
export const MAX_EVENTS = 1000, PAGE = 100, RETRY_FIRST = 1000, RETRY_MAX = 60_000;
