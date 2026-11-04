# handtransfer · 听办·急诊通

面向院前急救 / 急诊分诊的免穿戴手语双向沟通辅助终端。

- 聋人打手语 → 骨架 → 词 + 置信度 → 多轮澄清 → 医护侧文字
- 医护说话 → 文字 + 手语 / 大字 → 回给聋人
- 配套急救病史码（过敏史、基础病、用药、紧急联系人）

> 本仓库只放代码与过程文档，参赛材料在 `手到声来-大创分析/`。

## 成员与目录归属

| 代号 | 姓名 | 负责目录 |
|---|---|---|
| `wu` | 吴浩然 | 算法 / recognition |
| `jin` | 进杰 | `进杰-课程系统/`（课程内容 + 训考用平台） |
| `li` | 礼靖 | 项目管理 |
| `xx` | 晓雪 | 产品审核 |
| `xh` | 小慧 | 申报材料 |

共享区：`contracts/`（只读）、`data/scenarios/`、`docs/`、`scripts/`、`hardware/`（无人认领）。

> 「我是谁」写在 `CLAUDE.local.md`（各人不同，不提交仓库）。
> 新成员克隆后请先创建自己的 `CLAUDE.local.md`。

## 铁律

1. **目录主权**：只改自己目录。要改别人的，先在 issue 里 @ 对方。
2. **禁止 `git add .`** —— 先 `git status` 看清楚再 add。
3. **禁止对 `main` 强推**。`main` 只有吴浩然能直接推，其他人一律走 PR。
4. **大文件永不进仓库**：模型、视频、数据集、密码 / token。
5. **不能自己 approve 自己的 PR**；合并统一用 **Squash and merge**，合并后删分支。
6. 中文目录名在命令行里**必须加引号**。
7. `contracts/` 改动要两个相关模块负责人都 approve。

## Git 工作流

```bash
git switch main && git pull --rebase          # 每天开工第一件事
git switch -c feat/jin-course-list            # 分支：feat/fix/docs/<代号>-<一句话>
git push -u origin feat/jin-course-list
```

- 提交前缀：`feat` `fix` `docs` `refactor` `test` `chore`
- 一个分支只做一件事，**活超过 3 天就拆**
- 已在自己分支上写了几天，每天同步一次：`git fetch origin && git rebase origin/main`
- 冲突解决**别猜别人的逻辑**，解决不了就让人去问
- 每天收工跑一次 `scripts/backup.ps1`

## GitHub CLI

仓库协作走 `gh`（GitHub 官方命令行），账号 / token 状态见 `CLAUDE.local.md`。

```bash
gh pr create --fill           # 提 PR，自动取分支名和提交信息
gh pr checks --watch          # 盯 CI，失败立刻看到
gh pr list                    # 看 PR 列表
gh pr checkout 123            # 拉别人的 PR 到本地看
gh pr merge --squash          # 合入（会自动提示删分支）

gh issue create               # 开 issue（改别人目录前先开）
gh issue list
gh issue close 12

gh run list                   # CI 运行记录
gh run watch
gh repo view --web            # 浏览器打开本仓库
```

PR 要求：只做一件事、不超过 300 行、填模板（改了什么 / 怎么验证 / 影响谁）、
描述里写 `Closes #12` 关联任务、至少 1 人 approve。

> 注意：当前 token 没有 `workflow` 权限，要用 Actions 相关命令（`gh workflow run` /
> `gh run rerun`）之前先跑一次 `gh auth refresh -s workflow`。

## 场景包机制

换场景**不改代码**，只换数据：

```
data/scenarios/<场景>/
├── vocab.csv          # 词表（急诊 50–80 词）
└── task-scripts/      # 任务脚本（15–20 个）
```

`recognition` 只认 `vocab_id`，`server` 只认 `script_id`，`terminal` 只渲染 server 的消息。

## 环境

- Python 3.11 / 3.12（**别用 3.14 跑 torch**）
- Node.js 20 / 22 + pnpm
- Git 2.40+

## 文档入口

| 文件 | 内容 |
|---|---|
| `CONTRIBUTING.md` | 协作规范（第 0 节讲 main 的保护现状，必读） |
| `docs/架构与接口边界.md` | 模块边界 |
| `docs/上手操作手册.md` | 逐步操作 |
| `docs/策略/README.md` | 战略依据 v3 |
