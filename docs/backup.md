# 生产备份（Issue #109）

对生产库 `app_db` 做定时备份。权威备份是 `scripts/backup.sh` 产生的
`pg_dump`（custom 格式，`-Fc`），整库备份，包含全部表与数据——玩家档案、
全部词库及单词、逐词学习进度（`word_progress`）、复习记录、成就、每日统计，
以及账号与会话。应用内「导出进度」JSON（见末尾）只是每用户一次的二级导出，
不能替代整库备份。

- 脚本：`scripts/backup.sh`（`bash -n` 与 shellcheck 干净）
- 默认输出：`<仓库>/backups/`（已加入 `.gitignore`，不要提交）
- 保留策略：**7 天日备 + 4 周周备**，过期由每次备份运行自动清理
- 默认只做本地备份；异地拷贝见下文，由部署者自行填目标

## 快速开始

脚本在仓库里没有执行权限（100644），统一用 `bash` 调用。

```bash
# Docker 部署（树莓派方案一）：在宿主机上跑，对运行中的 db 服务 pg_dump
bash scripts/backup.sh --mode compose
# 不用 Docker 的部署（树莓派方案二）：直连 DATABASE_URL
# （DATABASE_URL 未设置时，脚本读仓库 .env 里的 DATABASE_URL 行；
# 再未设置则用 PGDATABASE / PGUSER / PGHOST 等 libpq 环境变量）
bash scripts/backup.sh --mode direct
# 不指定 --mode 时为 auto：docker compose 能连上 db 就用 compose，否则用 direct
bash scripts/backup.sh
# 同时再打包一份 pgdata 卷 tar（二级兜底，恢复仍以 pg_dump 为准）
bash scripts/backup.sh --include-volume
# 只清理过期备份，不产生新备份
bash scripts/backup.sh --cleanup-only
```

备份文件名：`<库名>-daily-YYYYMMDD-HHMMSS.dump`（如
`app_db-daily-20261206-030000.dump`）；每周 `BACKUP_WEEKLY_DOW`
（默认 `7`，即周日）那份日备会硬链接一份周备副本
`<库名>-weekly-YYYYMMDD.dump`，同目录同文件系统，不占双倍空间。
卷 tar 同名规则，后缀为 `-pgdata.tar.gz`。

备份完成后脚本会用 `pg_restore --list` 校验备份文件可读：compose 模式
在 db 容器内校验（宿主机不需要装 postgresql-client），direct 模式用
宿主机 `pg_restore`。校验失败的备份会被删掉，不会留下一个看似完整
的文件名（先写临时文件，成功后再改名；临时文件由 trap 在任何退出
路径清理，超期残留的临时文件也会被清理规则删掉）。

常用环境变量（也可用同名命令行参数覆盖，见 `bash scripts/backup.sh --help`）：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `BACKUP_DIR` | `<仓库>/backups` | 备份输出目录 |
| `BACKUP_KEEP_DAILY_DAYS` | `7` | 日备保留天数 |
| `BACKUP_KEEP_WEEKLY_DAYS` | `28` | 周备保留天数（4 周） |
| `BACKUP_WEEKLY_DOW` | `7` | 哪天生成周备（`date +%u`，1=周一 … 7=周日） |
| `BACKUP_INCLUDE_VOLUME` | `0` | `1` = 同时打包 pgdata 卷 tar |
| `POSTGRES_USER` / `POSTGRES_DB` | `postgres` / `app_db` | compose 模式的库用户 / 库名 |
| `PGDATA_VOLUME` | `<仓库目录名>_pgdata` | compose 模式的卷名；仓库目录改名后显式指定 |
| `PGDATA_DIR` | （空） | direct 模式 + `--include-volume` 时的宿主机数据目录 |
| `COMPOSE_FILE` | `<仓库>/docker-compose.yml` | compose 文件位置 |
| `DOCKER_BIN` | （空） | compose / auto 模式；显式指定 docker 可执行文件完整路径。未设置时脚本先查 `PATH`，再按 `/usr/local/bin`、`/opt/homebrew/bin`、`~/.local/bin` 的顺序找 docker（见 launchd 一节） |

清理规则：按文件修改时间算，日备超过 `BACKUP_KEEP_DAILY_DAYS` 天、
周备超过 `BACKUP_KEEP_WEEKLY_DAYS` 天的删掉（`find -mtime +N`，
即严格超过 N×24 小时）。只删本脚本命名规则的文件，不动其他文件。

## 定时备份

默认用**宿主机定时任务**，不另起备份容器（取舍见下节）。

### Linux / 树莓派（cron）

```bash
crontab -e
# 每天 03:00 备份一次（Docker 部署）
0 3 * * * /bin/bash /home/pi/word-island/scripts/backup.sh --mode compose >> /var/log/word-island-backup.log 2>&1
# 不用 Docker 的部署：把 --mode compose 换成 --mode direct
# （脚本从自身位置推导仓库根目录，cron 里不需要先 cd）
```

cron 环境变量极少：用脚本绝对路径；`DATABASE_URL` 走仓库 `.env`
（direct 模式自动读）或在 crontab 行首写 `DATABASE_URL=…`。
确认 cron 在跑：看日志文件末尾的 `backup: 完成。`，并定期检查
`backups/` 里最新文件的日期。

### macOS（launchd；cron 已废弃）

`~/Library/LaunchAgents/com.wordisland.backup.plist`：

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.wordisland.backup</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>/Users/你/word-island/scripts/backup.sh</string>
    <string>--mode</string>
    <string>compose</string>
  </array>
  <key>StartCalendarInterval</key>
  <dict><key>Hour</key><integer>3</integer><key>Minute</key><integer>0</integer></dict>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>StandardOutPath</key><string>/tmp/word-island-backup.log</string>
  <key>StandardErrorPath</key><string>/tmp/word-island-backup.log</string>
</dict>
</plist>
```

**launchd 下 docker 找不到（Issue #120）**：launchd 的默认 `PATH` 只有
`/usr/bin:/bin:/usr/sbin:/sbin`，而 Docker Desktop 的 `docker` 常在
`/usr/local/bin`（Intel）或 `/opt/homebrew/bin`（Apple Silicon），有的
安装在 `~/.local/bin`，所以上面示例 plist 里必须补 `EnvironmentVariables`
的 `PATH`。双保险：`backup.sh` 自己也会按
`PATH` → `/usr/local/bin/docker` → `/opt/homebrew/bin/docker` →
`~/.local/bin/docker` 的顺序找 docker（auto 模式也一样），找不到才报错。
注意两点：
- plist 的值**不支持 `$HOME` 展开**，不要在 plist 里写 `$HOME/...`；
  若 docker 只在 `~/.local/bin`，要么在 `/usr/local/bin` 建一个软链接
 （`ln -s ~/.local/bin/docker /usr/local/bin/docker`），要么在 plist 的
  `EnvironmentVariables` 里加一条 `DOCKER_BIN`，值写死完整路径，例如
  `<key>DOCKER_BIN</key><string>/Users/你/.local/bin/docker</string>`。
- `DOCKER_BIN` 显式指定时优先级最高；若它指向的文件不存在或不可执行，
  脚本会直接报错退出（auto 模式也不会静默回退到 direct）。

```bash
# 加载（macOS 13+；旧系统用 launchctl load -w 同一文件）
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.wordisland.backup.plist
launchctl list | grep wordisland   # 确认已加载
# 直连部署把 compose 换成 direct；Docker Desktop 须处于运行状态
```

注意：macOS 自带 bash 是 3.2，脚本只用 bash 3.2 兼容的写法。

### 为什么默认宿主机定时，而不是另起一个备份容器

| 方案 | 优点 | 缺点 |
| --- | --- | --- |
| **宿主机 cron / launchd（默认）** | 无额外容器与镜像要维护；用宿主机现成的调度器与日志；备份直接对已运行的 db 做 `exec` 或直连；失败在宿主机日志里一眼可见；零额外运行时开销 | 依赖宿主机调度器配好；宿主机须有 docker CLI（compose 模式）或 pg_dump（direct 模式） |
| 另起一个备份容器 | 自包含，随 compose 栈一起走；宿主机不需要 cron / pg_dump | 容器里跑 cron 很别扭（要常驻一个 cron 守护进程并看护它）；输出目录要挂卷；又多一个镜像要更新；故障藏在容器日志里；单机家庭部署属于过度设计 |

结论：默认宿主机定时。如果部署者坚持所有东西都在 compose 里，
同一份脚本也能在容器里跑（compose 模式需挂载 docker socket，
或 direct 模式传 `DATABASE_URL`），以后再加一个 backup 服务即可，
不需要改脚本。

## 异地拷贝（可选，默认只做本地）

本地备份防误删与误操作，不防整机丢失。异地拷贝是可选的，
**默认不做**；目标由部署者自己填，本项目不假设你已有任何云账号。
备份文件含全部用户数据，传到异地前建议先加密
（例如 rclone 的 crypt 远端，或 `age` / `gpg` 加密后再传），
密钥与备份分开保管。

### 方案 A：rsync / scp 到另一台机器

```bash
# 另一台机器（家里的另一台电脑、NAS、VPS）先建好目录；把下面两处换成你自己的
rsync -avz /home/pi/word-island/backups/ 你@另一台机器:/path/to/word-island-backups/
# 只传最新一份也可以：
scp /home/pi/word-island/backups/app_db-daily-*.dump 你@另一台机器:/path/to/word-island-backups/
# 配合 cron：备份命令后追加一行 rsync；建议先配好 SSH 免密登录
```

### 方案 B：rclone 到 R2 / S3

```bash
rclone config   # 按提示建一个远端（R2 与 S3 都用 s3 后端；填你自己的账号与桶名）
rclone copy /home/pi/word-island/backups/ 远端名:桶名/word-island-backups/ --include '*.dump'
# 加密后上传：先建一个 crypt 远端指向上述远端，再 copy 到 crypt 远端
```

两个方案二选一即可；异地那份同样建议保留“7 天日备 + 4 周周备”
（rsync 加 `--delete` 会同步删除过期文件，不加则异地越攒越多，
由部署者自己决定）。

## 恢复演练

备份没演练过等于没备份。**演练只在空的演练库上做，绝不在生产库上
直接恢复；恢复前先确认目标库名。** 建议每月至少演练一次，
或每次改动备份脚本 / 升级 Postgres 大版本后演练一次。

```bash
# 1. 建空的演练库（direct 模式示例；compose 部署在命令前加
#    docker compose exec db，并把 psql/createdb 的目标库参数相应替换）
# 注意：Debian / Raspberry Pi OS 上本地 Postgres 默认 peer 鉴权，
# 以 pi 等普通用户身份裸跑 createdb/psql/pg_restore 会报
# FATAL: role "pi" does not exist。下面 direct 模式的命令统一加
# sudo -u postgres 前缀（或改走 TCP：PGHOST=127.0.0.1 PGUSER=postgres，
# 密码走 .env / PGPASSWORD）。
sudo -u postgres createdb app_db_restore_drill

# 2. 恢复最近的一份备份
sudo -u postgres pg_restore -d app_db_restore_drill backups/app_db-daily-YYYYMMDD-HHMMSS.dump
# compose 部署：备份文件在宿主机，用 stdin 传进容器
# docker compose exec -T db pg_restore -U postgres -d app_db_restore_drill < backups/app_db-daily-YYYYMMDD-HHMMSS.dump

# 3. 核对：表 33 个，迁移记录 12 条（0000–0011）
sudo -u postgres psql -d app_db_restore_drill -c \
  "SELECT count(*) FROM information_schema.tables WHERE table_schema='public';"
# 应为 33
sudo -u postgres psql -d app_db_restore_drill -c "SELECT count(*) FROM drizzle.__drizzle_migrations;"
# 应为 12
sudo -u postgres psql -d app_db_restore_drill -c "SELECT hash FROM drizzle.__drizzle_migrations;"
# 应列出 12 条 hash，与 drizzle/meta/_journal.json 里的 12 条迁移
# 按集合一致即可，不按顺序比对：__drizzle_migrations.created_at 取的
# 是 journal 的 when，而 0002 的 when（1796103481820）晚于 0003
# （1796027854547），ORDER BY created_at 会把 0002/0003 对调，
# 与 journal 的 idx 顺序不一致

# 4. 核对：逐表行数与源库一致
for t in $(sudo -u postgres psql -d app_db -t -A -c \
  "SELECT table_name FROM information_schema.tables WHERE table_schema='public' ORDER BY 1"); do
  echo "$t $(sudo -u postgres psql -d app_db -t -A -c "SELECT count(*) FROM \"$t\"")"
done > /tmp/source-counts.txt
for t in $(sudo -u postgres psql -d app_db_restore_drill -t -A -c \
  "SELECT table_name FROM information_schema.tables WHERE table_schema='public' ORDER BY 1"); do
  echo "$t $(sudo -u postgres psql -d app_db_restore_drill -t -A -c "SELECT count(*) FROM \"$t\"")"
done > /tmp/restored-counts.txt
diff /tmp/source-counts.txt /tmp/restored-counts.txt && echo "行数一致"
# 重点表可单独再查：users / words / word_progress / decks / review_logs

# 5. 演练完删演练库
sudo -u postgres dropdb app_db_restore_drill
```

演练通过的标准：`pg_restore` 零报错退出；表数 25、迁移记录 9 条；
逐表行数与源库完全一致。任何一项不符，先不要动生产库，
查备份文件是否完整（`pg_restore --list <备份文件>` 能否列出内容；
compose 部署的宿主机若没装 postgresql-client，改用
`docker compose exec -T db pg_restore --list < <备份文件>`）
与备份日志。

## 回滚（生产库出问题时）

```bash
# 1. 停掉 app（别停 db），防止恢复过程中有新写入
docker compose stop app
# 2. 确认要恢复到 app_db（恢复会覆盖当前数据；不确定就先恢复到演练库核对）
#    custom 格式备份用 pg_restore；--clean 表示先删掉库里已有的同名对象再恢复
docker compose exec -T db pg_restore -U postgres -d app_db --clean \
  < backups/app_db-daily-YYYYMMDD-HHMMSS.dump
# 不用 Docker 的部署：pg_restore -d app_db --clean backups/app_db-daily-YYYYMMDD-HHMMSS.dump
# 3. 启动旧版本镜像（先 git checkout 到出问题前的版本）
docker compose up -d --build
# 4. 检查：curl http://localhost:3000/api/health 应为 {"ok":true}；
#    再按上一节第 3–4 步核对表数与行数
```

卷 tar 恢复（只有 pg_dump 不可用时才走这条路）：先停整个栈，
再把 tar 解回卷里（卷名默认 `word-island_pgdata`）：

```bash
docker compose down
docker run --rm -v word-island_pgdata:/data -v "$PWD":/backup busybox \
  tar xzf /backup/app_db-daily-YYYYMMDD-HHMMSS-pgdata.tar.gz -C /
docker compose up -d
```

注意：迁移本身不删任何行；回滚只是把数据恢复到备份那一刻，
备份之后产生的数据会丢失。卷 tar 是运行中数据库的数据目录快照，
只是二级兜底，恢复以 pg_dump 为准。

## 应用内「导出进度」JSON 的定位

词库页右上角「导出进度」会下载一份 JSON，包含玩家档案、全部词库及单词、
已解锁成就与每日汇总统计；**自备份 v2（Issue #14）起，导出已包含逐词
学习进度**（`wordProgress` / `reviewLogs` / `studySessions` 等 SRS 核心
数据），导入后可恢复排期。**Issue #155 起，导出还包含逐词攻克模型字段**
（`weight` / `spellStreak` / `reviewStreak` / `conquered`）**与道具、
建筑、任务领取记录**（`inventory` / `buildings` / `taskClaims`），导入时
按自然键幂等恢复；#155 之前的旧备份缺这些字段/段，导入时按缺省值/空处理。
它是每用户一次的手动导出，适合换设备或单账号迁移，不能替代整库 `pg_dump`
（不含账号与会话、字典缓存等，也不覆盖多账号）。建议定期导出一份作为补充，
不要只依赖它。

## 故障排查

- `docker compose exec db ...` 报错 / `Cannot connect to the Docker daemon`：
  compose 模式要求 Docker 在运行且当前目录就是仓库（或 `COMPOSE_FILE`
  指向正确位置）；树莓派上确认 `docker compose ps` 能看到 db。
- launchd 下 `找不到 docker 命令` / `compose 模式需要 docker 命令`：
  见上节 launchd 的 PATH 说明——先确认 plist 里补了 `EnvironmentVariables`
  的 `PATH`（`/usr/local/bin:/opt/homebrew/bin:...`），再确认 `docker`
  确实在其中一个常规位置（`ls -l /usr/local/bin/docker /opt/homebrew/bin/docker ~/.local/bin/docker`）；
  位置特殊时用 `DOCKER_BIN` 写死完整路径。
- `pg_dump: command not found`（direct 模式）：装 PostgreSQL 客户端。
  compose 模式的备份与校验都在 db 容器里跑（`pg_dump` / `pg_restore`
  用容器自带的），宿主机只需 docker CLI；但宿主机上手动跑
  `pg_restore --list <备份文件>` 或 direct 模式的演练命令仍需
  postgresql-client，没装就改用 `docker compose exec -T db pg_restore --list < <备份文件>`。
- 备份文件 0 字节或校验失败：看日志里的 pg_dump 报错；常见原因是
  密码不对（compose 模式检查 `POSTGRES_USER` / `POSTGRES_DB` 与
  `docker-compose.yml` 是否一致）与磁盘满了（`df -h`）。
  校验失败的备份会被脚本删掉，不会留下一个看似完整的文件名；
  备份中途失败的临时文件（`.tmp`）由 trap 清理，万一残留也会被
  下次运行的清理规则按超期删掉。
- 周备没有生成：只有 `BACKUP_WEEKLY_DOW` 那天（默认周日）才生成；
  当天没跑备份就不会有当周周备。
- 磁盘空间：custom 格式备份约等于库数据量；卷 tar 与其相当；
  保留策略已自动清理过期文件，仍建议给 `backups/` 留至少两倍库大小。
