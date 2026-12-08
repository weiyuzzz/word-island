# 树莓派部署指南

把 Word Island 跑在家里的树莓派上，在外面用手机 / 电脑随时背单词。

## 硬件与系统要求

- 树莓派 4 / 5（建议 4GB 内存以上；1GB 的老型号跑 `next build` 会内存不足，可改用「本地构建镜像」方式）
- 64 位 Raspberry Pi OS（`uname -m` 输出 `aarch64`）
- 建议 U 盘 / SSD 做系统盘或数据盘，Postgres 长期写 SD 卡有损耗

## 方案一：Docker Compose（推荐）

```bash
# 1. 安装 Docker（官方脚本支持 arm64）
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker $USER   # 重新登录生效

# 2. 拿到代码
sudo apt install -y git
git clone https://github.com/weiyuzzz/word-island.git
cd word-island

# 3. 改密码：编辑 docker-compose.yml，把两处 change-me-please 换成强密码

# 4. 构建并启动（首次构建约 10 分钟，之后秒起；migrate 服务会先执行
#    drizzle/ 下的全部迁移，再启动应用）
docker compose up -d --build

# 5. 查看状态
docker compose logs -f app
docker compose logs migrate   # 应一次成功退出
curl http://localhost:3000/api/health   # {"ok":true} 即成功
```

首次启动时 migrate 服务先执行数据库迁移，再启动应用；第一个注册的账号
成为管理员并接管升级前遗留的单人数据。之后每个注册账号都会获得独立的
内置词库副本（5 库 130 词）与初始玩家档案。

> 内存不足 4GB 时在本地电脑构建 arm64 镜像再导入树莓派：
> ```bash
> docker buildx build --platform linux/arm64 -t word-island . --load
> docker save word-island | ssh <pi> docker load
> ```

## 方案二：不用 Docker，直接跑

```bash
# Node 22（arm64）
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs git

# PostgreSQL（树莓派源里是 15，本项目兼容）
sudo apt install -y postgresql
sudo -u postgres psql -c "create database app_db; alter user postgres password 'your-password';"

git clone https://github.com/weiyuzzz/word-island.git
cd word-island
echo "DATABASE_URL=postgresql://postgres:your-password@127.0.0.1:5432/app_db" > .env
npm ci
npm run db:migrate   # 执行 drizzle/ 下的全部迁移（建表 / 补列）；升级存量库前先备份，见 docs/migrations.md
npm run build
npm start   # 生产模式；想开机自启用 pm2 或 systemd
```

开机自启（systemd）示例 `/etc/systemd/system/word-island.service`：

```ini
[Unit]
Description=Word Island
After=network.target postgresql.service

[Service]
WorkingDirectory=/home/pi/word-island
Environment=NODE_ENV=production
EnvironmentFile=/home/pi/word-island/.env
ExecStart=/usr/bin/npm start
Restart=always
User=pi

[Install]
WantedBy=multi-user.target
```

`sudo systemctl enable --now word-island`

## 外网访问：三种方式

### Tailscale（推荐，免费、加密、不开端口）

项目已有完整登录系统：注册 / 登录（scrypt 加盐哈希 + HttpOnly 会话 Cookie，会话存 `sessions` 表），未登录访问自动跳转登录页；第一个注册的账号自动成为管理员，管理员可在 `/admin` 后台创建账号、重置密码与删除账号（服务端 `requireAdmin` 二次鉴权）。即便如此，直接把端口暴露到公网仍有被暴力破解或扫描的风险，Tailscale 组一个只有你自己的虚拟局域网是最省心的方案，手机装上就能访问：

```bash
# 树莓派上
curl -fsSL https://tailscale.com/install.sh | sh
sudo tailscale up
tailscale ip -4   # 记下 100.x.x.x
```

手机 / 笔记本安装 Tailscale 并登录同一账号，浏览器访问 `http://100.x.x.x:3000` 即可。开启 MagicDNS 后还可以用主机名访问。

### Cloudflare Tunnel（有自己的域名时）

免费、自带 HTTPS，也不用在路由器开端口：

```bash
tailscale 方案之外的选择：
cloudflared tunnel --url http://localhost:3000
# 或绑定自己的域名：cloudflared tunnel create word-island && cloudflared tunnel route ...
```

### 路由器端口转发 + DDNS（不推荐）

除非加一层反向代理 + 鉴权，否则不建议：应用虽有登录与管理员鉴权，但直接暴露公网仍可能被暴力破解或扫描利用，扫到端口的人至少能尝试登录你的账号。

### 限流 IP 信任设置（TRUST_PROXY）

登录 / 注册 / TTS 的 IP 维度限流要从请求头取客户端 IP，而 IP 头只有在
反代后面才是可信的——直连时客户端可以自己填任意 `X-Forwarded-For` /
`CF-Connecting-IP`。部署方式决定信任与否，部署者在 `.env` 里声明：

| 部署方式 | 设置 | 行为 |
| --- | --- | --- |
| Tailscale 直连（推荐） | 不设（默认） | 忽略所有 IP 头，IP 维度限流跳过；用户名 / 每用户维度照常生效 |
| 路由器端口转发直连 | 不设（默认） | 同上 |
| Cloudflare Tunnel | `TRUST_PROXY=true` | 信任 Cloudflare 追加的 IP（`CF-Connecting-IP` 优先，其次 XFF 末项） |
| 自建反向代理（Nginx 等） | `TRUST_PROXY=true` | 信任反代追加的 IP（XFF 末项，其次 `x-real-ip`） |

只在应用前面确实有 Cloudflare Tunnel 或反向代理时才设 `true`——直连
部署设 `true` 会让客户端伪造的 IP 头重新生效，IP 维度限流可被绕过
（Issue #163）。无论哪种模式，拿不到可信 IP 时都不会直接拦请求
（不 fail-closed），只是跳过 IP 维度；用户名 / 每用户维度限流不受影响。

`TRUST_PROXY` 同时决定会话 Cookie 的 secure 标志是否采信
`X-Forwarded-Proto`（Issue #173 N10）：代理模式下反代传来的
`x-forwarded-proto=https` 才加 secure；直连模式一律不带 secure（直连
即明文 HTTP，客户端自带的协议头不可信、直接忽略）。生产部署只经
HTTPS 反代暴露，不直接暴露 HTTP 端口；Tailscale 内网直连是明文 HTTP，
secure 标志必须豁免，否则浏览器不存 Cookie、登录不上。

## 备份

生产备份（定时、保留策略、异地拷贝、恢复演练、回滚）见
[`docs/backup.md`](backup.md)，用 `scripts/backup.sh` 做 `pg_dump`
整库备份，可选再打包 `pgdata` 卷。

词库页右上角还有「导出进度」，会下载包含玩家档案、全部词库及单词、
已解锁成就与每日汇总统计的 JSON；自备份 v2（Issue #14）起，导出已包含
逐词学习进度（`wordProgress` / `reviewLogs` / `studySessions` 等 SRS
核心数据），可作为单账号手动导出的补充，但不能替代整库 `pg_dump`。

## 更新版本

```bash
cd word-island && git pull
docker compose up -d --build   # Docker 方案：migrate 服务先跑迁移再起应用；升级存量库前先备份，见 docs/migrations.md
# 或：git pull && npm ci && npm run db:migrate && npm run build && sudo systemctl restart word-island
```
