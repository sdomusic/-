# 账号收支统计工作台（Docker 独立部署版）

多账号月度收支台账：毛收入、投流费用、净收入、直接/综合 ROI、马登返投流、平均返点率、实际收入。
带总览看板（筛选联动、趋势图、利润结构拆解）、台账录入、历年收益、备份与工具
（Excel 导入、CSV/Excel/JSON 导出、JSON/ZIP 恢复、自动快照回滚、Telegram 夜间自动备份）。

零第三方依赖：Node 24 内置 `node:sqlite` + `http`，数据存 SQLite 文件，Docker volume 持久化。

## 快速部署（Docker Compose）

```bash
cp .env.example .env
# 编辑 .env：至少把 APP_PASSWORD 改成你自己的密码（公网部署务必设置）
docker compose up -d --build
```

打开 `http://服务器IP:8787`（端口在 `.env` 的 `PORT` 里改），输入任意用户名 + 你设置的密码即可。

查看状态 / 日志 / 停止：

```bash
docker compose ps          # 健康检查状态
docker compose logs -f     # 日志
docker compose down        # 停止（数据在 volume 里，不会丢）
```

## 配置（.env）

| 变量 | 说明 | 默认 |
| --- | --- | --- |
| `PORT` | 对外端口 | `8787` |
| `TZ` | 时区，Telegram 定时备份按此时区 | `Asia/Shanghai` |
| `APP_PASSWORD` | 访问密码（Basic Auth，用户名任意）；留空则不设密码 | 空 |
| `SEED_FILE` | 可选 seed 文件（容器内路径），仅数据库为空时导入一次 | 不导入 |

## 数据与备份

- 数据文件：容器内 `/data/workbench.db`，存在 Docker volume `workbench-data` 里，
  重建容器、升级镜像都不会丢；`docker compose down -v` 才会删 volume，慎用。
- 页面内「备份与工具」可以：导出 CSV / Excel / JSON、下载 ZIP 备份包、
  从 JSON/ZIP 恢复、Excel 导入到指定年度；每次导入/恢复前自动留一份快照，可一键回滚。
- 迁移旧数据：把旧工作台导出的 JSON 或 ZIP 备份在「备份与工具」里恢复即可。
- 本工程包**不内置任何账本数据**。`seed.example.json` 是空格式示例：
  如需首次启动就带数据，把你的 JSON 备份改名为 `seed.json` 放进工程目录，
  在 Dockerfile 里加一行 `COPY seed.json ./`（或挂载进容器），
  并在 `.env` 设置 `SEED_FILE=/app/seed.json`。注意 seed 含账本数据时不要传到公开仓库。

## Telegram 夜间自动备份

在「备份与工具 → Telegram 夜间自动备份」里填 Bot Token、Chat ID、每天时间，启用定时并保存。
服务端每分钟检查一次，到点把 ZIP 备份包发到你的机器人。
Token 只存在服务器数据库里，页面只显示掩码、不会回显明文；不需要时点「清除 Token」。

## 不用 Docker 直接跑（可选）

需要 Node ≥ 24：

```bash
PORT=8787 APP_PASSWORD=你的密码 node server.mjs
# 数据默认存 ./data/workbench.db，可用 DATA_DIR 改目录
```

## 目录结构

```
server.mjs          服务端（API + SQLite + 备份/Telegram 定时，零依赖）
public/index.html   已构建的前端（单文件）
client-src/         前端源码（React + TypeScript，供二次开发参考）
Dockerfile / docker-compose.yml / .env.example
seed.example.json   可选 seed 格式示例（空数据）
```

## 安全提醒

- 公网部署请务必设置 `APP_PASSWORD`，并建议在前面加一层 HTTPS 反向代理（Caddy / Nginx）。
- `.env`、数据库文件、导出的备份里有你的账本和 Bot Token，不要提交到 Git 仓库
  （`.gitignore` 已默认忽略 `.env` 和 `*.db`）。

## 传到 GitHub

建议建**私有仓库**（账本程序本身没秘密，但没必要公开）。在解压后的目录里执行：

```bash
git init
git add .
git status   # 确认列表里没有 .env、*.db、seed.json（.gitignore 已默认忽略）
git commit -m "账号收支工作台 Docker 版"
git branch -M main
git remote add origin https://github.com/你的用户名/你的仓库.git
git push -u origin main
```

注意：

- `.env`（含你的访问密码）、数据库、含真实账本的 `seed.json` 永远不要提交；
  `git add .` 前先 `git status` 扫一眼。
- 如果用 GitHub 网页拖拽上传，别漏掉以 `.` 开头的文件
  （`.gitignore`、`.dockerignore`、`.env.example`），漏了 `.gitignore`
  以后很容易把 `.env` 误传上去。用上面的 git 命令传最稳。
- 服务器上部署：`git clone` 仓库 → `cp .env.example .env` 改密码 →
  `docker compose up -d --build`。以后更新：`git pull && docker compose up -d --build`
  （数据在 volume 里，不受影响）。
