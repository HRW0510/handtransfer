# scripts/ —— 一键脚本

**负责人：吴浩然**

放"让新人十分钟跑起来"的脚本，别放业务逻辑。

| 脚本 | 作用 | 状态 |
|---|---|---|
| `install-python312.ps1` | 装 Python 3.12 到仓库内 `.tools/`（不动系统 PATH） | 可用 |
| `backup.ps1` | **每日备份**：把远程仓库完整镜像到 `D:\backup\`，保留最近 14 份 | 可用 |
| `ci/check_structure.py` | 仓库结构自检（CI 与本地共用） | 可用 |
| `ci/check-powershell.ps1` | 所有 `.ps1` 语法 + 中文脚本的 BOM 检查 | 可用 |

暂无 `check-env.ps1` / `dev.ps1` / `demo.ps1`——等后端和前端能跑起来再写，**先别在文档里许愿**。

## 规矩

- 脚本必须**换个目录也能跑**（用 `$PSScriptRoot`，不要写死绝对路径）
- 含中文的 `.ps1` **必须存成 UTF-8 with BOM**（Windows PowerShell 5.1 否则按 GBK 读，中文乱码 + 报"字符串缺少终止符"）
- 改了脚本要在本文件写一句"这次改了什么"
