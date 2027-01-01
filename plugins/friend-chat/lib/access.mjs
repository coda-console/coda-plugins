// 好友对话只给机主本人：会话的读、写、草稿，附件服务与共用清单都只问这一处。

/**
 * `caller`（宿主给的 ctx.caller）是不是机主本人：自己的客户端（含经本人别的机器转来的，带 `machine`）、本插件自己、没有 `principal` 的宿主内部调用都是；
 * 好友（直接的 `friend`、经委托的 `delegatedFriend`）、别的插件、访客不是。
 */
export const fromOwner = caller => !(caller?.friend || caller?.delegatedFriend || (caller?.plugin && caller.plugin !== 'friend-chat') || caller?.principal?.owner === false);
