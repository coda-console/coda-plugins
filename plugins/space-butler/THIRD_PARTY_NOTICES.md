# 第三方素材声明

空间管家插件的**代码**采用 [MIT 许可](LICENSE)。`view/sprites/` 下的**角色美术素材**不属于插件代码，采用 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) 许可。

## 来源

- 原作者：**Ryu JaeHyun**
- 上游仓库：<https://github.com/springtiger07/codex-chibi-girl-pets>（`main` 分支）
- 许可：Creative Commons Attribution 4.0 International，<https://creativecommons.org/licenses/by/4.0/>

| 角色 | 原名 | 原作者 | 来源 | 许可 |
| --- | --- | --- | --- | --- |
| Pina | Pina Codex Pet | Ryu JaeHyun | <https://github.com/springtiger07/codex-chibi-girl-pets/tree/main/Pina> | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| Miyu | Miyu Codex Pet | Ryu JaeHyun | <https://github.com/springtiger07/codex-chibi-girl-pets/tree/main/Miyu> | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| Codi | Codi Codex Pet | Ryu JaeHyun | <https://github.com/springtiger07/codex-chibi-girl-pets/tree/main/Codi> | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |
| Lumi | Lumi Codex Pet | Ryu JaeHyun | <https://github.com/springtiger07/codex-chibi-girl-pets/tree/main/Lumi> | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) |

## 我们做了什么改动

对每个角色，从上游 `spritesheet.webp`（1536 × 2288，8 列 × 11 行，格大小 192 × 208，带透明通道）裁出所需的少数几帧：

| 本插件状态 | 上游动画 | 帧数 |
| --- | --- | --- |
| `idle` | `idle` | 1 |
| `working` | `running` | 2 |
| `waiting` | `waiting` | 2 |
| `wave` | `waving` | 2 |

裁切时按各角色这些帧的并集外框统一缩放到 256 × 256、脚底对齐，完整保留透明通道，并重新编码为轻量 WebP（`view/sprites/<角色>/<状态>-<序号>.webp`）。除裁切、缩放与重新编码外，没有修改画面内容。

> Pina Codex Pet by Ryu JaeHyun, licensed under CC BY 4.0.
> Miyu Codex Pet by Ryu JaeHyun, licensed under CC BY 4.0.
> Codi Codex Pet by Ryu JaeHyun, licensed under CC BY 4.0.
> Lumi Codex Pet by Ryu JaeHyun, licensed under CC BY 4.0.
