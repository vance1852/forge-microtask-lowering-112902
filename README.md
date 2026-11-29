# 推理任务编排 DSL：异步降低与观察等价核查

把合成推理任务的编排脚本写成一种小型声明式语言（`.orch`），在本地按不同**宿主**的
事件循环语义执行，并核查“合并步骤”之后到底还兑现了哪些**前台观察承诺**。

核心问题：两个执行**最终返回值相同，不代表前台看到的预览相同**。微任务
`show draft`（预览可取）与 `on cancel` 的 `undo draft`（前台订阅取消）谁先被感知，
取决于它们在微任务队列里的相对位置。只核对最后字符串会把本该取消的预览送到前台。
本工具把**动作轨迹**和**前台回执**作为一等产物来核查。

## 交换约定（与 fixtures 一致）

- `tick`/`turn` 只表示模拟轮次，不代表真实时间。
- microtask FIFO；取消能否被感知，以它与脚本微任务的**排队相对位置**为准。
- 前台 ack 对应 `host / run / action`；**`sent` 不等于 `observed`**。
- 后端返回相同值，不代表同一条前台动作实际发生。

## 语言

```text
workflow <名字> {
  prepare <数据>                 # 本地数据准备，前台不可见
  microtask show draft           # 把预览排入微任务队列（前台动作）
  timer ping                     # 定时器回调（compact 不排空 timer）
  await score                    # 轮次边界；作业可 ok / error 结算
  return summary                 # 立即返回
  on cancel undo draft; cleanup bounded within 2   # 有界完成的取消清理
  on error emit retry            # 错误分支
}
```

- 步骤种类：`prepare` / `microtask` / `timer` / `await` / `return` / `on cancel` / `on error`。
- 分支体动作：`undo <目标>`、`cleanup [bounded within N]`、`emit <动作>`。
- `#` 起注释；`;` 或换行分隔；每个 AST 节点带 `loc`（行:列）与 `stepId`。
- `bounded within N` 声明取消清理必须在 N 步内完成，越界产生 `CLEANUP_UNBOUNDED` 诊断。

## 宿主模型

| 宿主 | yields | combine | ack | cancelQueuePosition |
| --- | --- | --- | --- | --- |
| `native` | microtask, timer | 关 | inline（同轮 observed） | fifo（队尾，按相对位置） |
| `compact` | microtask | 开 | deferred（sent 与 observed 分离） | head（取消先于脚本微任务被感知） |

- `combine=true` 时，相邻且中间无观察屏障的 `prepare` 可合并到同一轮。
- 合并若会改变错误/取消的可见先后，降低器**拒绝融合**，回指两个源位置，
  并在报告里给出应改用的保守形式（`native`：关闭 combine、逐 await 保留轮次）。

## 命令

```bash
# 解析并打印带源位置的 AST
node src/cli.mjs parse fixtures/program.txt

# 按宿主降低为 turn 计划（融合/拒绝、冲突源位置、每轮观察窗口）
node src/cli.mjs lower fixtures/program.txt --host=compact --records=fixtures/records.json

# 在指定宿主与场景下本地执行：轨迹 seq、前台 receipts、诊断
node src/cli.mjs simulate fixtures/program.txt --host=native \
  --scenario='{"outcomes":{"score":"ok"},"cancel":[{"target":"draft","afterTurn":0}]}'

# 枚举合法调度（ok/error × 取消相对位置），去重后查看取消与异常相遇的动作顺序
node src/cli.mjs explore fixtures/program.txt --host=compact --includeCancel

# 比较保守宿主与合并宿主的观察等价；不等价时给可复跑 witness（退出码 2）
node src/cli.mjs verify fixtures/program.txt --records=fixtures/records.json --all

# 用前台 已送/已撤销/未确认 事件核对哪次实际执行留下了前台记录（退出码 2）
node src/cli.mjs reconcile fixtures/program.txt --records=fixtures/records.json --all
```

## 降低器如何指出“两步不能互换”

`lower` 输出的 `conflictEdges` 给出每条顺序约束的原因与两个源位置：

- `foreground-order`：两个前台动作的可见先后被源程序固定。
- `turn-boundary`：`await` 是轮次边界，交换会改变错误/取消被感知的轮次。
- `cancel-visibility`：微任务与 `undo` 的相对排队位置决定取消能否被前台感知。
- `cancel-order` / `error-order`：分支固定了取消/异常与清理的可见顺序。

## 前台对账（reconcile）

输入前台三类事件，与源脚本在宿主下的合法执行逐一核对：

- `attributed`：前台记录能归因到某次合法执行（含 host/run/动作类型/源步骤）。
- `orphan`：前台声称发生，但任何合法执行都不会产生该动作。
- `missing`：该 run 对应场景里必然 `observed`、前台却没有确认的动作。

回执动作类型（`show` / `undo` / `emit`）与目标对象（如 `draft`）分开记账，
因此“同值不同动作”不会被混为一谈。

## 作为库使用

```js
import { parse, loadHosts, lower, simulate, compareRuns, reconcile } from './src/index.mjs';

const program = parse(sourceText);
const hosts = loadHosts();
const nativeRun = simulate(program, hosts.native, scenario);
const compactRun = simulate(program, hosts.compact, scenario);
const verdict = compareRuns(nativeRun, compactRun); // { equivalent, witness, divergences }
```

## 测试

```bash
npm test   # node --test，标准库零依赖，Node >= 24
```

## 资料完整性

`fixtures/manifest.json` 保存 `program.txt` 与 `records.json` 原始字节的 SHA-256，
`input.mjs` 的 `readInput()` 读取时会核对；可传入另一个同格式资料目录。
