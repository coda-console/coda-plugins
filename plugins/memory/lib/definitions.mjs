// 研究记忆（OptMem 引擎）全部常量的唯一事实源，规范名的校验器 isName，加上带错误码的 fail。
// 清单（package.json）、Skill、README 与测试里出现的数字都必须等于这里的值；.dickda/lints/memory-architecture.mjs 核对清单一侧。
// 这个文件不碰文件系统，也不 import 任何模块。
//
// 一条日志记录是 `#<id> <YYYY-MM-DD> <text>` 补空格到 LOG_REC - 1 字节再加 `\n`；记录头最长 39 字节（id 最多 26 位数字），
// 所以正文上限 ENTRY_MAX = 560 字节，约 186 个汉字。一条树记录是摘要补空格到 TREE_REC - 1 字节再加 `\n`。
//
// 错误码全集（fail 的第一个参数只能取这些，另有 main.mjs 经宿主抛出的 forbidden、no_session、workspace_unavailable、workspace_invalid、
// name_required（多本或无声明环境省略了 name）、name_conflict（多台启用同名本）、holder_offline（持有机连不上）、
// discovery_incomplete（还没问清各机）、name_disabled（本机已停用这个名字））：
//   invalid_argument    参数不合法：名字不合规，文本为空、多行、含控制字符、超长，块写法不对，part、snapshot、limit、pattern 越界
//   book_not_found      没有这本记忆（没建过，或持有机已停用它）
//   wrong_block         nap 给的不是下一个待压缩的块
//   not_found           forget 的位置没有摘要
//   out_of_range        zoom 的块整个落在现有记忆之后
//   store_corrupt       LOG.txt 不是本引擎写出的形状（宽度、编号、换行不对），或记忆目录里的条目不是普通文件、目录
//   summary_corrupt     树记录空白或不是合法 UTF-8
//   config_invalid      记忆目录里的 config 写错了
//   memory_dir_outside  记忆目录经符号链接指到了状态目录之外
//   target_exists       认领旧库时目标记忆本已存在：不覆盖
//   source_missing      认领旧库时源目录没有 LOG.txt
//   recall_too_costly   远程调用的 recall 正则在预算内没匹配完，已中止
//   recall_cancelled    远程调用的 recall 被取消
//   lock_timeout        等记忆本的锁超时

export const LOG_REC = 600, TREE_REC = 568, RAW_MAX = 16;          // 物理布局，不可配置
export const ENTRY_MAX = Math.min(TREE_REC - 8, LOG_REC - 40);     // 560
export const KNOBS = { WAKE_LINES: 96, ENTRY_CHARS: 560, PART_CHARS: 20000, PART_LINES: 500 };
export const WAKE_LINES_MIN = 8, WAKE_LINES_MAX = 1000;
export const PART_CHARS_MAX = 200_000, PART_LINES_MAX = 2000;
export const RESULT_BYTES_MAX = 1024 * 1024; // 整个工具结果的 JSON 必须小于 1 MiB。
export const LOG_FILE = 'LOG.txt', TREE_DIR = 'TREE', CONFIG_FILE = 'config';
export const OPERATIONS = ['list', 'create', 'wake', 'note', 'nap', 'recall', 'zoom', 'forget'];
export const READ_ONLY = ['list', 'wake', 'recall', 'zoom'];       // 清单里标 safe: true 的恰是这四个
export const RECALL_LIMIT_MAX = 200, PATTERN_MAX = 512, LIST_LIMIT_MAX = 200;
export const NAME_MAX = 64;
// 规范名：1–64 字节的小写 ASCII slug，不是 Windows 的保留设备名。声明、工具、流、设置与认领都只用这一个校验器。
const NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/, RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/;
export const isName = value => typeof value === 'string' && value.length <= NAME_MAX && NAME.test(value) && !RESERVED.test(value);
export const fail = (code, message) => Object.assign(new Error(message), { code });
