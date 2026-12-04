// 研究记忆（OptMem 引擎）全部常量的唯一事实源，加上带错误码的 fail。
// 清单（package.json）、Skill、README 与测试里出现的数字都必须等于这里的值；.dickda/lints/memory-architecture.mjs 核对清单一侧。
// 这个文件不碰文件系统，也不 import 任何模块。
//
// 一条日志记录是 `#<id> <YYYY-MM-DD> <text>` 补空格到 LOG_REC - 1 字节再加 `\n`；记录头最长 39 字节（id 最多 26 位数字），
// 所以正文上限 ENTRY_MAX = 560 字节，约 186 个汉字。一条树记录是摘要补空格到 TREE_REC - 1 字节再加 `\n`。
//
// 错误码全集（fail 的第一个参数只能取这些，另有 main.mjs 经宿主抛出的 forbidden、no_session、workspace_unavailable，
// 以及同仓选路的 identity_unavailable（宿主说不出目录属于哪个仓）、repo_conflict（同仓有多份非空记忆）、holder_offline（持有那份的机器连不上）、
// not_holder（转到的机器已不持有这个仓）、retired（本机这份已停用而别处没有）、repo_mismatch（非空日志的目录已换 Git origin，与归属不同）、
// holder_disabled（插件在持仓目录不生效）、discovery_incomplete（还没确认完各机公布的持有信息））：
//   invalid_argument    参数不合法：文本为空、多行、含控制字符、超长，块写法不对，part、snapshot、limit、pattern 越界
//   wrong_block         nap 给的不是下一个待压缩的块
//   not_found           forget 的位置没有摘要
//   out_of_range        zoom 的块整个落在现有记忆之后
//   store_corrupt       LOG.txt 不是本引擎写出的形状（宽度、编号、换行不对），或记忆目录里的条目不是普通文件、目录
//   summary_corrupt     树记录空白或不是合法 UTF-8
//   config_invalid      记忆目录里的 config 写错了
//   memory_dir_invalid  记忆目录设置不是仓内相对目录
//   memory_dir_outside  记忆目录经符号链接指到了仓库之外
//   memory_dir_not_empty  导入旧仓内记忆时，项目级记忆目录里已有文件（但没有 LOG.txt），需要手工处理
//   not_ready           远程第一次写一份还没有 LOG.txt、持有机又没打开过的共享仓：旧仓内记忆可能还没导入，先在持有机的会话里 wake 一次
//   recall_too_costly   共享调用的 recall 正则在预算内没匹配完，已中止
//   recall_cancelled    共享调用的 recall 被取消
//   lock_timeout        等项目锁超时
//   not_implemented     骨架阶段的占位，实现合齐后不得再出现

export const LOG_REC = 600, TREE_REC = 568, RAW_MAX = 16;          // 物理布局，不可配置
export const ENTRY_MAX = Math.min(TREE_REC - 8, LOG_REC - 40);     // 560
export const KNOBS = { WAKE_LINES: 96, ENTRY_CHARS: 560, PART_CHARS: 20000, PART_LINES: 500 };
export const WAKE_LINES_MIN = 8, WAKE_LINES_MAX = 1000, DEFAULT_MEMORY_DIR = '.memory';
export const PART_CHARS_MAX = 200_000, PART_LINES_MAX = 2000;
export const RESULT_BYTES_MAX = 1024 * 1024; // 整个工具结果的 JSON 必须小于 1 MiB。
export const LOG_FILE = 'LOG.txt', TREE_DIR = 'TREE', CONFIG_FILE = 'config';
export const OPERATIONS = ['wake', 'note', 'nap', 'recall', 'zoom', 'forget', 'where'];
export const READ_ONLY = ['wake', 'recall', 'zoom', 'where'];      // 清单里标 safe: true 的恰是这四个
export const RECALL_LIMIT_MAX = 200, PATTERN_MAX = 512;
export const fail = (code, message) => Object.assign(new Error(message), { code });
