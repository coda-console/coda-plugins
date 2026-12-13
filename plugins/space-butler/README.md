# 空间管家

悬浮在屏幕上的 Q 版管家：轻点就能在本机带 `space-butler` 与 `coda-admin` 标签的空目录里发起管家会话，并显示本机待签的控制面操作与近期管家会话。需要 Coda API Level 36 及以上。

## 安装与用法

先在 Coda 的「设置 → 插件 → 商店」安装 `@coda-console/space-butler`，之后唯一入口是 **设置 → 插件 → 空间管家**：

1. 打开「显示浮窗」。
2. 配置「所用 Agent」（从浮窗发起新会话时预选的 Agent）与「悬浮角色」（Pina、Miyu、Codi、Lumi）。
3. 建议把插件的生效范围设为 `coda-admin`，这样管家 Skill 只在管理目录里生效。

管家目录默认自动定位：本机带 `space-butler` 与 `coda-admin` 标签的空目录；没有时，浮窗会提示一键准备（在控制面签批后创建）。也可以在设置里指定目录 ID。

「准备管家目录」只是向本机控制面提一条创建目录的待签操作，要你本人在控制面签署后才会创建：

- 提交在途时面板锁住：Esc（输入框与页面两条按键路径）、轻点角色、长按或右键换菜单、拖动都关不掉它，重复点击也只发一次；在途时拖到屏幕边缘松手（或拖动被取消）也不贴边藏起面板，提交之前就按下的拖动也一样，结案后拖动照常贴边。等到回复、超时或目录已出现才解锁。
- 新排上或已有一条在排：打开控制面，面板写明「待你签署」并留「去控制面签署」；复用的那条可能已被拒，另有「重新发起」（强制再提一条）。
- 控制面明确拒绝（`forbidden`）、或确定没有发起（读不到目录或待签、没发出去、调用明确什么也没做即 `effects: none`）：写明原因，可以直接重试。
- 结果不明（等了 20 秒没有回音；提议调用超时、断线或副作用不明，可能已经送达；或控制面没给出明确结果）：不当成功也不当失败，面板请你先「去控制面核对」（只打开控制面，不提议）；次要按钮「核对并重试准备」不强制，面板在点之前写明：它会先查待签，有可复用的就沿用那一条，读不到待签就不提议，目录仍缺且没有可复用的才会向控制面提交一条新的待签提议，只有你本人在控制面签署后才会创建目录。
- 页面与 `main.mjs` 之间沿用 `prepareProject` / `prepared` 消息，每一轮带自己的 `request` 序号，`main.mjs` 原样回显（同时按下的几轮仍共用一次提议）；页面只认当前这一轮的回复。上一轮的计时、发送失败与迟到回复都结束不了后续这一轮，目录出现即结束等待，之后的计时与回复不再生效。

## 交互

| 操作 | 效果 |
| --- | --- |
| 轻点角色 | Mac：正头顶向上长出输入框，回车发起管家会话。iPhone：直达原生新会话草稿页 |
| 长按 450ms 或右键 | 菜单：最近会话、控制面（带待签数）、收起到边缘、设置路径 |
| 拖动 | 角色跟着走；拖到屏幕左右边缘后身子藏到屏幕外、只探出半个脑袋，轻点弹出来站好 |

角色旁的小红点是本机待签的控制面操作数，小问号表示数量暂时未知。

拖动从按下的位置算起，按住不动时等动作变化再刷新。首次加载时短暂显示爪印，收到配置后显示所选角色。配置迟到或图片加载失败会自动重试，换动作时保留上一张可用的画面。

## 文件

- `main.mjs`：同步设置、定位管家目录、统计待签数、汇总近期管家会话。
- `view/`：浮窗界面与规则，`view/sprites/` 是角色帧图。
- `view/float.js` 和桌面宠物共用拖动、窗口提交、帧调度及素材加载逻辑。两份随插件独立发布，仓库检查会核对内容一致。
- `skills/space-butler/`：管家行为 Skill。
- 申请的权限：`coda/project@1` 读、`coda/thread@1` 读、`coda/control@1` 读与调用（不含 `admin`）。

## 许可与美术素材署名

插件代码采用 [MIT 许可](LICENSE)。角色美术素材采用 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) 许可，来自 [Codex chibi girl pets](https://github.com/springtiger07/codex-chibi-girl-pets)：

> Pina Codex Pet by Ryu JaeHyun, licensed under CC BY 4.0.
> Miyu Codex Pet by Ryu JaeHyun, licensed under CC BY 4.0.
> Codi Codex Pet by Ryu JaeHyun, licensed under CC BY 4.0.
> Lumi Codex Pet by Ryu JaeHyun, licensed under CC BY 4.0.

我们从上游 `spritesheet.webp` 裁出所需状态帧、保留透明通道并重新编码为轻量 WebP，详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
