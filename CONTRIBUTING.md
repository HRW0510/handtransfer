# 协作规范（五个人用同一个仓库）

目标：五个人能**同时写代码、互不踩脚**，主分支任何时候都能跑。

一句话原则：**小步提交、短分支、早合并、目录不越界。**

> 规则底本见 [`docs/团队规则.md`](docs/团队规则.md)（六条 + 违规处理）。本文与它冲突时，以它为准。

---

## 0. 先读这条：main 的保护现状

GitHub 免费个人账号的**私有仓库不执行分支保护规则**。仓库设置页会出现黄条：

> ⚠️ Your rulesets won't be enforced on this private repository until you move to GitHub Team organization account.

意思是：规则可以配，但**不会真的拦人**。实测直接 `git push origin main` 会成功。

所以我们没有技术拦网，靠**约定 + 备份**。三条硬约定，违反一次就当场回滚：

1. **只有吴浩然能直接推 `main`**，其他人一律推自己的分支、网页提 PR。
2. **任何人对 `main` 都不许 `git push --force`**，包括吴浩然。
3. **每天收工跑一次备份**（`scripts/backup.ps1`），保证任何事故都能从本地恢复。

万一 `main` 被冲掉了：

```powershell
git reflog                      # 找出事前的那条提交哈希
git switch main
git reset --hard <哈希>
git push --force origin main    # 唯一允许对 main 强推的场合，且要两个人在场确认
```

> 想真正锁死：仓库转 **Public**（规则免费生效）或升级 **GitHub Pro**（$4/月）。
> 目前选的是"私有 + 纪律"，等比赛结束需要公开时再转。

---

## 1. 分支

`main` 是唯一主分支。**约定：只有吴浩然直接推，其他人一律走 PR**（原因见第 0 节）。

每个人从 `main` 拉自己的分支，命名：

```
feat/<代号>-<一句话>     例：feat/whr-speech-asr
fix/<代号>-<一句话>      例：fix/cjj-course-list
docs/<一句话>            例：docs-contract-v1
```

- 代号：`whr`（吴浩然）/ `cjj`（陈进杰）/ `clj`（陈礼靖）/ `lxx`（黎晓雪）/ `cxh`（陈小慧）；共享区用 `all`
- 全小写、连字符，别用中文和空格（中文目录名在命令行里要敲引号，很烦）
- 一个分支只做一件事；**活超过 3 天就拆**

每天开工第一件事（别在旧代码上写新功能）：

```bash
git switch main
git pull --rebase
git switch -c feat/whr-speech-asr
```

已经在自己的分支上写了两天，也要每天同步一次主干：

```bash
git fetch origin
git rebase origin/main
```

## 2. 提交

```bash
git status          # 先看清楚自己改了什么，再 add
git add whr-algorithm/speech/
git commit -m "feat(speech): 接上 ASR 输出"
```

- 前缀：`feat` `fix` `docs` `refactor` `test` `chore`
- 一个提交干一件事，别把"改格式 + 写功能"混在一起
- **禁止 `git add .`**——一定先看 `git status`，不然会把模型、视频、别人的改动一起提上去
- 大文件（模型、视频、数据集）**永远不进仓库**，见 `.gitignore`

## 3. Pull Request

推送分支：

```bash
git push -u origin feat/whr-speech-asr
```

GitHub 上会自动弹出"Compare & pull request"，或者点 New pull request 选你的分支。

一个 PR 的要求：

| 要求 | 说明 |
|---|---|
| 只做一件事 | 标题写清楚，比如"识别模块输出置信度" |
| 不超过 300 行 | 超了就是该拆 |
| 描述填模板 | PR 模板会自动出现，写清楚"改了什么 / 怎么验证 / 影响谁" |
| 关联 issue | 描述里写 `Closes #12`，合并后自动关掉任务 |
| 至少 1 人 approve | **不能自己批自己**，CODEOWNERS 会自动指派人 |
| 能跑 | 自己先跑一遍，把验证方式写在描述里 |

合并方式统一用 **Squash and merge**（main 历史干净，出问题好回滚）。合并后点 **Delete branch**。

## 4. 每日 / 每周节奏

| 时间 | 做什么 |
|---|---|
| 每天开工 | `git switch main && git pull --rebase`，看一眼 Projects 看板 |
| 每天收工 | 把当天做完的推到自己的分支（哪怕没做完，推上去就是备份） |
| 周三晚 | 群里发三句话：**做完了什么 / 在做啥 / 卡在哪** |
| 周日 20:00 | **集成日**：所有人 `rebase origin/main` → 把自己的分支合进 main → 一起跑一遍 demo |
| 周日 22:00 | 更新 `README.md` 的「当前进度」表 + 传 30 秒 demo 录屏到 `docs/demo/` |

集成日的作用是**强制收口**：五个人的活每周至少有一天能拼在一起，不然到第 4 周会发现拼不起来。

## 5. 冲突怎么处理

冲突几乎都是因为"两个人改了同一个文件的同一块"。预防优先：

1. **目录主权**：只改自己目录。要改别人的，先 issue 里 @ 对方。
2. **接口先行**：`contracts/` 里先定死输入输出，各自对着契约写（前端用 mock，后端返回假数据），就不会互相等。
3. **早合并**：分支活得越久，冲突越大。超过 3 天没合就先合一次。

真冲突了：

```bash
git fetch origin
git rebase origin/main        # 有冲突会停下来
# 打开文件，找 <<<<<<< ======= >>>>>>> 三块，改成最终要的样子
git add <改好的文件>
git rebase --continue         # 反复到 rebase 结束
git push --force-with-lease   # 只推自己的分支，绝不对 main 用
```

- 解决冲突时**别猜别人的逻辑**，看不懂就打电话问，5 分钟说清楚比闷头改 1 小时快
- 任何时候都**不要**对 `main` 用 `--force`

## 6. 谁能改什么

| 路径 | 谁能改 | 怎么改 |
|---|---|---|
| 自己名下的文件夹 | 本人 | 正常分支 + PR |
| 别人的文件夹 | 原则上不改 | issue 里说，由本人改 |
| `contracts/` | 两个相关模块负责人 | 单独 PR + 两人都 approve |
| `data/` | 吴浩然 + 进杰 | 词表/脚本改版要新建文件，别原地覆盖 |
| `hardware/` | 目前无人 | 想接就开 issue 认领 |
| `README.md` / `docs/` | 任何人 | PR |
| `main` 分支 | 吴浩然 | 其他人只能通过 PR；吴浩然负责合并与事故恢复 |

## 7. 绝对不要做的事

- ❌ 直接往 `main` 推代码
- ❌ `git push --force` 到 `main` 或别人的分支
- ❌ 提交模型文件、视频、数据集、密码/token
- ❌ 一个 PR 改 10 个文件、动 5 个模块
- ❌ `git add .` 之后不看就 commit
- ❌ 自己 approve 自己的 PR
- ❌ 分支放一周不 rebase（周五才想起来合）

## 8. 新人第一次上手清单

1. 装 Git、VS Code，登录 GitHub
2. `git clone <仓库地址>`
3. VS Code 装插件：GitLens、GitHub Pull Requests、Git Graph
4. 从 `main` 拉一个 `docs/<你的名字>-readme` 分支
5. 在自己文件夹的 `README.md` 里写清楚"我负责什么"，顺手把根 README 分工表里自己的名字补上
6. commit → push → 开 PR → 找一个人 approve → squash merge
7. 走完这一圈，你就知道整套流程了

> 第一次 PR 故意改一行 README，是为了让流程跑通一次，不是浪费时间。
