<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/sathew1337/ciflakes/main/docs/banner-dark.png">
  <img alt="ciflakes：找出 GitHub Actions 里失败后重新运行又通过、浪费 CI 时间的作业" src="https://raw.githubusercontent.com/sathew1337/ciflakes/main/docs/banner-light.png" width="100%">
</picture>

# ciflakes

[![npm](https://img.shields.io/npm/v/ciflakes)](https://www.npmjs.com/package/ciflakes)
[![CI](https://github.com/sathew1337/ciflakes/actions/workflows/ci.yml/badge.svg)](https://github.com/sathew1337/ciflakes/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[English](README.md) | 简体中文

找出 GitHub Actions 里那些失败后重新运行、在同一个提交上又通过的作业，并算出它们浪费了多少 CI 时间。

ciflakes 读取的是仓库已有的运行历史。不需要添加配置，不需要注册账号，也不需要改动工作流。

```sh
npx ciflakes owner/repo
```

![ciflakes 分析 vitejs/vite](https://raw.githubusercontent.com/sathew1337/ciflakes/main/docs/demo.gif)

下面是 2026 年 12 月 9 日对 [vitejs/vite](https://github.com/vitejs/vite) 的真实报告：

```
vitejs/vite · last 30 days · 5,328 runs

101 flaky failures in 8 jobs wasted 3h 48m of runner time and took 86 retries.
Median wait before a retry: 6m 56s.

WASTED  FAILED   RUNS   RATE  JOB
2h 35m      62  1,011   6.1%  CI / Build&Test: node-26, windows-latest
   25m       8    948   0.8%  CI / Build&Test: node-26, macos-latest
   19m       9    949   0.9%  CI / Build&Test: node-20, ubuntu-latest
   12m       9    948   0.9%  CI / Build&Test: node-22, ubuntu-latest
 8m 7s       6    946   0.6%  CI / Build&Test: node-26, ubuntu-latest
 7m 6s       4    943   0.4%  CI / Build&Test: node-24, ubuntu-latest
   28s       2    319   0.6%  ecosystem-ci trigger / trigger
   20s       1      9  11.1%  Prepare Release / Prepare release PR

Left out 1 pull request check of the title or labels, which pass on a re-run
once the pull request is fixed: Semantic Pull Request / Semantic Pull Request.
```

101 次不稳定失败里有 62 次来自同一个 Windows 作业 `node-26, windows-latest`，3 小时 48 分钟里它占了 2 小时 35 分钟。应该先看这个作业。

本文档译自英文版 [README.md](README.md)。两者有出入时，以英文版为准。

## 目录

- [为什么需要它](#为什么需要它)
- [安装](#安装)
- [快速上手](#快速上手)
- [ciflakes 如何判定作业不稳定](#ciflakes-如何判定作业不稳定)
- [示例](#示例)
- [GitHub Action](#github-action)
- [配置](#配置)
- [速率限制与缓存](#速率限制与缓存)
- [ciflakes 不做的事](#ciflakes-不做的事)
- [常见问题](#常见问题)
- [参与贡献](#参与贡献)
- [许可证](#许可证)

## 为什么需要它

CI 变红的时候，总得有人回答一个问题：这次是真的出错了，还是它又随机失败了一次？大多数团队的做法是点一下 “Re-run failed jobs”，然后等着。Actions 页面不会告诉你这种情况多久发生一次，是哪些作业造成的，也不会告诉你耗掉了多少运行器时间。

ciflakes 用你已有的数据回答这些问题：

- 哪些作业在代码没有任何改动的情况下先失败、后通过
- 每个作业出现这种情况的频率
- 失败的那几次尝试占用了多少运行器分钟数
- 大家在重新运行之前等了多久

## 安装

需要 Node.js 22 或更高版本。

不安装直接运行：

```sh
npx ciflakes owner/repo
```

或者全局安装：

```sh
npm install -g ciflakes
```

ciflakes 需要一个 GitHub 令牌才能拿到够用的速率限制。如果你装了 [GitHub CLI](https://cli.github.com) 并且已经登录，ciflakes 会自动使用它的令牌。否则请设置 `GITHUB_TOKEN`：

```sh
export GITHUB_TOKEN=ghp_...   # 对公开仓库，不带任何权限范围的经典令牌就够了
```

对私有仓库，令牌需要有该仓库 Actions 的读取权限。一个带 “Actions: Read-only” 的细粒度令牌就足够。

没有令牌 ciflakes 也能运行，但 GitHub 每小时只允许 60 次请求，只够分析很小的仓库或很短的时间段。

## 快速上手

```sh
# 你的仓库最近 30 天
npx ciflakes my-org/my-repo

# 只看主 CI 工作流，最近 14 天
npx ciflakes my-org/my-repo --workflow ci.yml --days 14

# 任何公开仓库都可以，例如
npx ciflakes vitejs/vite
```

`owner/repo` 就是仓库 GitHub 地址里 `github.com/` 后面的那一段。

在 GitHub 仓库的本地克隆里可以省略它：

```sh
cd my-repo
npx ciflakes
```

这时 ciflakes 会从 `git remote` 读取仓库：先看 `origin`，再看 `upstream`，最后看其他指向 github.com 的远程。它会打印出用的是哪一个。

在繁忙的仓库上第一次运行可能要一两分钟。之后的运行大部分响应来自本地缓存，几秒钟就能结束。

## ciflakes 如何判定作业不稳定

一个作业**在同一个提交上**先失败、后通过，就算不稳定。ciflakes 查找两种模式：

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/sathew1337/ciflakes/main/docs/how-it-works-dark.png">
  <img alt="三种情况。同一次运行被重新运行：第 1 次尝试失败，第 2 次通过，算作不稳定。同一个提交上的另一次运行：第一次运行失败，第二次通过，算作不稳定。每次尝试都失败：是真正的失败，不计入。" src="https://raw.githubusercontent.com/sathew1337/ciflakes/main/docs/how-it-works-light.png" width="100%">
</picture>

1. **同一次工作流运行被重新运行。** 作业的第 1 次尝试以 `failure` 或 `timed_out` 结束，同一次运行里后面的某次尝试以 `success` 结束。有人点 “Re-run failed jobs” 时就是这种情况。
2. **同一个提交上的另一次运行。** 同一个工作流、由同一种事件触发、`head_sha` 相同的两次运行。较早的那次有一个作业失败，较晚的那次同一个作业通过。有人手动重新触发工作流，或者把同一个提交再推送一次时就是这种情况。这条规则只用于 `push`、`merge_group` 和 `schedule` 运行：`pull_request` 运行测试的是与基础分支合并后的结果，还可能取决于标题或标签，所以后来的通过可能有正当原因。

一次事件即使同时符合两种模式，也只计一次。

不计入的情况：

- `cancelled`、`skipped` 和 `startup_failure` 结果
- 每次尝试都失败的作业，那是真正的失败
- 同一个提交上的 push 运行和 pull request 运行，因为它们是不同的事件，行为不同是合理的
- 在同一次尝试中其他作业失败之后才开始的作业，比如 “all checks passed” 这类汇总作业（会列在报告下方）
- 检查 Pull Request 标题或标签的作业，有人改好 Pull Request 之后重新运行就会通过（同样会列出）

被 `timeout-minutes` 中止的作业会以 `cancelled` 结束。ciflakes 会读取 GitHub 在这类作业上的注解，把超时的那些计入。

作业按完整名称匹配，包括矩阵的取值，所以 `test (node 20)` 和 `test (node 22)` 会分开报告。

报告里的数字：

| 列 | 含义 |
|---|---|
| `WASTED` | 后来又通过的那些失败尝试的总时长 |
| `FAILED` | 该作业的不稳定失败次数：失败之后跟着一次通过的尝试 |
| `RUNS` | 该作业在这段时间内的执行次数。被跳过的作业，以及 “Re-run failed jobs” 时 GitHub 为已通过作业生成的副本，都不计入 |
| `RATE` | `FAILED` 除以 `RUNS`。达到 5% 显示为红色 |

表格上方的 “retries” 是不稳定失败之后的重新运行次数，“median wait before a retry” 是一次失败尝试结束到下一次尝试开始之间的时间的中位数。每个作业在每个工作流里列一次，按浪费的时间排序。超过 20 个作业时，其余的合并成一行。

ciflakes 分不清不稳定的是测试，还是运行器、网络或第三方服务。这些都会表现为不稳定的作业，而无论哪种情况，时间都是白白花掉的。

## 示例

机器可读的输出：

```sh
npx ciflakes sathew1337/ciflakes-sandbox --days 7 --json
```

[ciflakes-sandbox](https://github.com/sathew1337/ciflakes-sandbox) 在 2026 年 12 月 9 日的结果：

```json
{
  "repo": "sathew1337/ciflakes-sandbox",
  "since": "2026-12-02T14:48:00.195Z",
  "until": "2026-12-09T14:48:00.195Z",
  "runs": 36,
  "jobs": [
    {
      "name": "test (slow)",
      "workflow": "Flaky",
      "executions": 13,
      "flakyFailures": 2,
      "flakyRate": 0.153846,
      "timeouts": 2,
      "wastedSeconds": 145,
      "lastFailureAt": "2026-12-09T14:13:43Z",
      "lastFailureUrl": "https://github.com/sathew1337/ciflakes-sandbox/actions/runs/48321035100/job/148363295336"
    },
    {
      "name": "test (random)",
      "workflow": "Flaky",
      "executions": 15,
      "flakyFailures": 3,
      "flakyRate": 0.2,
      "timeouts": 0,
      "wastedSeconds": 9,
      "lastFailureAt": "2026-12-09T00:53:53Z",
      "lastFailureUrl": "https://github.com/sathew1337/ciflakes-sandbox/actions/runs/48200089565/job/147949893841"
    }
  ],
  "hiddenJobs": 0,
  "summaryJobs": [],
  "prCheckJobs": [],
  "previous": null,
  "totals": {
    "flakyFailures": 5,
    "reruns": 5,
    "wastedSeconds": 154,
    "medianWaitSeconds": 17
  }
}
```

`jobs` 不包含被 `--min-reruns` 隐藏的作业（它们计在 `hiddenJobs` 里），而 `totals` 涵盖所有作业。`summaryJobs` 和 `prCheckJobs` 列出两处都不计入的作业。`previous` 默认为 `null`，只有用 `--trend` 拉取了上一个时间段，或者缓存里已有完整的上一个时间段时才有值；如果那个时间段没有浪费的时间，`wastedChangePercent` 为 `null`。

Markdown 格式，方便粘贴到 Issue 或团队聊天里：

```sh
npx ciflakes my-org/my-repo --markdown | pbcopy    # macOS；Linux 上用 xclip 或 wl-copy
```

与上一个同样长度的时间段比较浪费的时间：

```sh
npx ciflakes my-org/my-repo --trend
```

不加 `--trend` 时，如果本地缓存里已经有完整的上一个时间段（例如之前用两倍的 `--days` 运行过），比较结果仍然会显示。这时不会额外拉取任何数据，只要缺了一部分，就不显示比较。

给 README 用的徽章：

```sh
npx ciflakes my-org/my-repo --badge flaky.svg
```

![ciflakes-sandbox 的 flaky CI 徽章](https://raw.githubusercontent.com/sathew1337/ciflakes-sandbox/main/flaky.svg)

徽章显示的是作业执行中不稳定失败所占的比例。低于 1% 为绿色，1% 到 5% 为黄色，高于 5% 为红色。如果四舍五入到一位小数会跨过阈值，就显示两位：0.95% 在绿色徽章上仍然是 0.95%。徽章自带背景，所以在 GitHub 的浅色和深色主题下看起来一样。可以在 [ciflakes-sandbox](https://github.com/sathew1337/ciflakes-sandbox) 看到实际效果。

只有带重新运行或结果不一致的运行才会拉取作业，所以对其余的运行，徽章按每个工作流的一次典型运行来计数，取自已拉取的运行或最近的一次运行。作业全部被跳过的运行不计数。每个没有重新运行的工作流会多花一次请求。

只显示至少被重新运行 3 次的作业：

```sh
npx ciflakes my-org/my-repo --min-reruns 3
```

## GitHub Action

同一个包也可以作为 Action 运行，有两种模式。

### `report`：每周一个 Issue

创建一个带 `ciflakes` 标签的 Issue 并写入报告，同样的报告也会写进作业摘要。之后的运行会编辑这个 Issue，不会再开新的。ciflakes 靠标签和正文里的隐藏标记找到它，所以绝不会改动别人写的 Issue。把 Issue 关掉，下一次运行就会新开一个。

可以在 [ciflakes-sandbox](https://github.com/sathew1337/ciflakes-sandbox/issues?q=label%3Aciflakes) 看到实际效果。

```yaml
# .github/workflows/ciflakes-report.yml
name: Flaky CI report
on:
  schedule:
    - cron: "0 7 * * 1"   # 每周一 07:00 UTC
  workflow_dispatch:

permissions:
  actions: read
  issues: write

jobs:
  report:
    runs-on: ubuntu-latest
    steps:
      - uses: sathew1337/ciflakes@v1
        with:
          mode: report
          days: 7
```

### `annotate`：在 Pull Request 上留一条说明

当某个工作流在 Pull Request 上失败，而失败的作业在最近 30 天里有过不稳定记录时，ciflakes 会在这个 Pull Request 上留一条评论：

> `e2e (chromium, shard 2/4)` failed here. It failed and then passed on the same commit 12 times in the last 30 days, so this may not be caused by your change. [Latest flaky failure](#).

如果失败的作业没有不稳定的历史，ciflakes 不会出声。如果该工作流之后的运行再次失败，ciflakes 会编辑原来的评论，不会再加新的，所以每个被监视的工作流在一个 Pull Request 上最多只有一条评论。汇总作业和 Pull Request 标题检查永远不算不稳定。如果报告 Issue 存在，并且令牌可以读取 Issue，评论里会带上它的链接。

```yaml
# .github/workflows/ciflakes-annotate.yml
name: Flaky CI note
on:
  workflow_run:
    workflows: ["CI"]        # 要监视的工作流的名称
    types: [completed]

permissions:
  actions: read
  pull-requests: write
  issues: read               # 可选，用于链接到报告 Issue

jobs:
  annotate:
    if: github.event.workflow_run.conclusion == 'failure'
    runs-on: ubuntu-latest
    steps:
      - uses: sathew1337/ciflakes@v1
        with:
          mode: annotate
```

ciflakes 从不检出或运行 Pull Request 里的代码。它只通过 API 读取运行的元数据，所以配合 `workflow_run` 用在来自 fork 的 Pull Request 上是安全的。

### Action 输入

| 输入 | 默认值 | 说明 |
|---|---|---|
| `mode` | `report` | `report` 或 `annotate` |
| `days` | `30` | 要分析的时间段长度 |
| `workflow` | 全部 | 只看一个工作流文件名，例如 `ci.yml` |
| `min-reruns` | `1` | 隐藏重新运行次数少于该值的作业 |
| `label` | `ciflakes` | 报告 Issue 的标签（`report` 模式） |
| `token` | `${{ github.token }}` | 调用 API 用的令牌 |

### Action 输出

| 输出 | 说明 |
|---|---|
| `issue-number` | 报告 Issue 的编号 |
| `issue-url` | 报告 Issue 的链接 |
| `flaky-failures` | 时间段内的不稳定失败次数 |
| `wasted-seconds` | 它们耗费的运行器时间，单位为秒 |
| `flaky-jobs` | `annotate`：失败的作业中有过不稳定记录的那些 |
| `comment-url` | `annotate`：评论的链接（写了评论时才有） |

默认的 `GITHUB_TOKEN` 对每个仓库每小时允许 1,000 次 API 请求。对大多数仓库的每周报告来说足够了。对非常繁忙的仓库，请使用 `days: 7`，或者传入一个限额更高的令牌。

## 配置

ciflakes 没有配置文件。所有设置都通过命令行参数或环境变量完成。

| 参数 | 默认值 | 说明 |
|---|---|---|
| `owner/repo` | 取自 `git remote` | 要分析的仓库。只有不在 GitHub 仓库的克隆里时才需要写 |
| `--days <n>` | `30` | 时间段的长度，从现在往前算 |
| `--workflow <file>` | 全部 | 只看这个工作流：文件名（`ci.yml` 也能匹配 `ci.yaml`）、路径或名称。可重复使用 |
| `--branch <name>` | 全部 | 只看这个分支上的运行。可重复使用 |
| `--min-reruns <n>` | `1` | 隐藏重新运行次数少于该值的作业 |
| `--trend` | 关 | 同时拉取上一个时间段，并显示浪费时间的变化。不加时，只有缓存里有完整的上一个时间段才显示变化 |
| `--json` | 关 | 输出 JSON，不输出表格 |
| `--markdown` | 关 | 输出 Markdown 表格 |
| `--badge <file>` | 关 | 把 SVG 徽章写入该文件 |
| `--token <token>` | 见下文 | GitHub 令牌 |
| `--no-cache` | 关 | 不读也不写本地缓存 |
| `--verbose` | 关 | 把请求数和缓存命中数打印到 stderr |

令牌取自下面第一个有值的来源：`--token`、`GITHUB_TOKEN`、`GH_TOKEN`、`gh auth token`。

| 变量 | 说明 |
|---|---|
| `GITHUB_TOKEN`、`GH_TOKEN` | GitHub 令牌 |
| `CIFLAKES_CACHE_DIR` | 缓存位置，默认 `~/.cache/ciflakes` |
| `NO_COLOR` | 关闭颜色 |
| `FORCE_COLOR` | 输出不是终端时也使用颜色 |

## 速率限制与缓存

为了少发请求，ciflakes 会：

- 按天列出工作流运行（带过滤条件的查询，API 最多返回 1,000 次运行）
- 只为被重新运行过的运行，或者与结果不同的另一次运行共用同一个提交的运行拉取作业详情
- 把每个响应缓存在 `~/.cache/ciflakes` 下，并用 `If-None-Match` 发送条件请求。对已认证的请求，GitHub 不把 `304 Not Modified` 响应计入速率限制
- 对 7 天前已经完成的运行不再询问

加上 `--verbose` 可以看到发了多少请求，有多少来自缓存。

## ciflakes 不做的事

- 它找的是不稳定的**作业**，不是作业内部不稳定的**测试**。测试级别的检测需要 JUnit 报告或日志解析，已在计划中。
- 如果后来的通过来自同一个提交上的另一次 pull request 运行，它不会把作业算作不稳定，因为这期间标题、标签或基础分支可能变了。
- `RUNS` 只对有过重新运行或结果不一致的运行是精确的。工作流其余已完成的运行都假定把该作业执行了一次，所以对只是偶尔才运行的作业，`RUNS` 可能偏高，`RATE` 会略微偏低。
- 不支持 GitHub Enterprise Server。
- 只支持 GitHub Actions。
- 它不会重新运行、跳过或隔离任何东西。它只读取和报告。
- 它不计算金额。运行器的价格因类型和套餐而异，所以报告显示的是时间。
- 除了 `api.github.com`，它不向任何地方发送数据。没有遥测。

## 常见问题

**能用在不属于我的仓库上吗？**
能，任何公开仓库都行。公开仓库的运行历史是公开的。私有仓库需要一个有 Actions 读取权限的令牌。

**为什么我的数字和 Actions 页面上看到的不一样？**
ciflakes 拉取数据时还在进行中的运行会被跳过。被取消的运行不计入。同一个提交上的 push 运行和 pull request 运行不会互相比较。加上 `--verbose` 和 `--json` 可以看到统计了什么。

**有个作业因为 GitHub 故障失败了，这算不稳定吗？**
ciflakes 会把它计入，因为这个作业在同一个提交上先失败、后通过。它无从知道作业为什么失败。如果某一周的数据主要来自一次故障，可以用 `--days` 缩短时间段。

**它会拖慢我的 CI 吗？**
不会。CLI 在你自己的机器上运行。Action 在你的 CI 结束后作为单独的工作流运行，只发 API 请求。

**在来自 fork 的 Pull Request 上运行 `annotate` 安全吗？**
这个 Action 通过 API 读取运行的元数据，不检出也不执行 Pull Request 里的任何代码。请保持上面示例里的权限，不要在那个工作流里加检出步骤。

**能用于 GitHub Enterprise Server 吗？**
暂时不能。

**第一次运行要多久？**
取决于仓库有多少次运行。一个月几百次运行的仓库几秒钟就能跑完。有几千次运行的仓库第一次可能要几分钟。之后的运行主要读缓存。

**缓存在哪里，怎么清除？**
在 `~/.cache/ciflakes`（或 `CIFLAKES_CACHE_DIR`）。删掉这个文件夹就清除了。只想在某一次运行中跳过缓存，用 `--no-cache`。

## 参与贡献

欢迎提 Issue 和 Pull Request，用英文写最方便处理。如果 ciflakes 把一个并不不稳定的作业标成了不稳定，或者漏掉了一个，请开一个 Issue，写上仓库、运行的链接和你预期的结果。这类反馈能让检测规则变得更准。

```sh
git clone https://github.com/sathew1337/ciflakes
cd ciflakes
npm install
npm test          # 使用录制好的 API 响应，不需要网络
npm run build
node dist/cli.js owner/repo
```

## 许可证

[MIT](LICENSE)
