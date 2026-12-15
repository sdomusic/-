# 账号收支统计工作台 (Docker + SQLite + TG 夜间自动备份)

## 功能亮点
- **SQLite 持久化**：数据保存在 `./data/workbench.db`，容器重建不丢失。
- **Web 一键备份与恢复**：在网页「测算与工具」中可直接下载 `.zip` 完整备份（含 `workbench.db` + JSON 快照），并支持上传 `.zip` 或 `.db` 一键恢复。
- **每天夜间自动打包发到 Telegram**：内置后台定时任务（默认每天凌晨 `03:00` 北京时间），自动热备份并打包成 `.zip` 发送到你的 Telegram 机器人。

## 1. 部署启动
```bash
docker compose up -d --build
```
访问 `http://localhost:8765` 即可使用。

## 2. 配置 Telegram 夜间自动备份
支持以下任意一种方式：
- **方式 A（推荐，直接在网页配置）**：打开工作台 →「测算与工具」→「Telegram 夜间自动备份」，填入 **Bot Token**、**Chat ID** 和备份时间，勾选「启用定时」并点击「保存设置」，可点「立即发送一次到 TG」测试。
- **方式 B（通过环境变量）**：在 `docker-compose.yml` 中填入 `TG_BOT_TOKEN`、`TG_CHAT_ID` 和 `BACKUP_TIME=03:00` 后重启容器。
