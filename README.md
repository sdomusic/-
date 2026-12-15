# 账号收支统计工作台 (Docker + SQLite 版)

基于 Python 原生标准库与 SQLite 数据库构建，通过 Docker Volume 持久化数据，方便跨机器部署与后续迭代。

## 1. 推送到你的 GitHub 仓库
解压后进入项目目录，执行以下命令推送到你的 GitHub：

```bash
git init
git add .
git commit -m "feat: 初始化账号收支统计工作台 Docker 版"
git branch -M main
git remote add origin https://github.com/<你的用户名>/<你的仓库名>.git
git push -u origin main
```

## 2. 本地或服务器 Docker 部署
```bash
git clone https://github.com/<你的用户名>/<你的仓库名>.git
cd <你的仓库名>
docker compose up -d --build
```
启动后在浏览器访问：`http://localhost:8765`

## 3. 数据持久化与后续迭代
- 数据库文件保存在宿主机当前目录的 `./data/workbench.db` 中（已在 `.gitignore` 中排除，不会泄露隐私数据到 GitHub）。
- 后续修改代码并推送后，只需执行：
  ```bash
  git pull && docker compose up -d --build
  ```
  容器重建后 `./data/workbench.db` 中的历史数据会完整保留。
